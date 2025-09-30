import axios from 'axios';
import schedule from 'node-schedule';
import { db, admin } from './firebase-admin.js';
import { config } from './config.js';

const firestoreLogger = {
  reads: 0,
  writes: 0,
  logRead(count = 1) {
    this.reads += count;
  },
  logWrite(count = 1) {
    this.writes += count;
  },
  printStats() {
    console.log('--- Firestore Stats ---');
    console.log(`Reads: ${this.reads}`);
    console.log(`Writes: ${this.writes}`);
    console.log('-----------------------');
  },
  reset() {
    this.reads = 0;
    this.writes = 0;
  },
};

// --- In-memory caches to prevent unnecessary database writes ---
let matchesCache = new Map();
let existingSeriesIds = new Set();
let existingTeamIds = new Set();

/**
 * Sanitizes a string to be used as a Firestore document ID.
 * @param {string} name The string to sanitize.
 * @returns {string} The sanitized string.
 */
const sanitizeDocId = (name) => {
  return name.toLowerCase().replace(/[\s/]/g, '-');
};

/**
 * Pre-loads existing series and team IDs from Firestore into in-memory sets.
 * This is done once on startup to avoid re-writing existing documents.
 */
const cacheExistingData = async () => {
  console.log('Caching existing series and teams from Firestore...');
  try {
    const seriesSnapshot = await db.collection('series').get();
    firestoreLogger.logRead(seriesSnapshot.size);
    seriesSnapshot.forEach(doc => existingSeriesIds.add(doc.id));

    const teamsSnapshot = await db.collection('teams').get();
    firestoreLogger.logRead(teamsSnapshot.size);
    teamsSnapshot.forEach(doc => existingTeamIds.add(doc.id));

    console.log(`Cached ${existingSeriesIds.size} series and ${existingTeamIds.size} teams.`);
  } catch (error) {
    console.error('Failed to cache existing Firestore data:', error);
  }
};

/**
 * Fetches data from the API and syncs it with Firestore.
 * It uses in-memory caches to only write new or changed documents.
 */
const syncApiToFirestore = async () => {
  console.log(`[${new Date().toISOString()}] Starting data sync...`);

  // 1. Get current 'Live' matches from DB for cleanup check later
  let liveDbMatchIds = new Set();
  try {
    const liveDbMatchesSnapshot = await db.collection('matches').where('status', '==', 'Live').get();
    firestoreLogger.logRead(liveDbMatchesSnapshot.size);
    liveDbMatchesSnapshot.forEach(doc => liveDbMatchIds.add(doc.id));
    console.log(`Found ${liveDbMatchIds.size} matches currently marked 'Live' in the database.`);
  } catch (error) {
    console.warn('Could not retrieve current live matches for cleanup check:', error.message);
  }

  try {
    const response = await axios.get(config.API_URL);
    const matchesFromApi = response.data;

    if (!Array.isArray(matchesFromApi) || matchesFromApi.length === 0) {
      console.log('No matches found in the API response. Sync complete.');
      return;
    }

    const batch = db.batch();
    const uniqueSeries = new Set();
    const uniqueTeams = new Set();
    const apiMatchIds = new Set(); // Tracks matches reported in the current API feed
    let writeCounter = 0;

    for (const match of matchesFromApi) {
      const matchId = match.matchid;
      if (!matchId) continue;

      apiMatchIds.add(matchId); // Track that this match is in the current API response

      // 1. Construct the new state of the match data
      let status = 'Upcoming';
      // Normalize live scores to integers for comparison
      const liveScoreHome = parseInt(match.score_home, 10) || 0;
      const liveScoreVisitors = parseInt(match.score_visitors, 10) || 0;

      if (match.match_score && match.match_score.trim() !== '') {
        status = 'Finished';
      } else if (liveScoreHome !== 0 || liveScoreVisitors !== 0) {
        status = 'Live';
      }

      let matchTimestamp = null;
      if (match.matchdate && match.matchtime) {
        try {
          const dateParts = match.matchdate.split('/'); // e.g., '28/09'
          const timeParts = match.matchtime.split(':'); // e.g., '20:30'

          if (dateParts.length === 2 && timeParts.length === 2) {
            const currentYear = new Date().getFullYear();
            const month = parseInt(dateParts[1], 10);
            const day = parseInt(dateParts[0], 10);
            
            // Assume the season runs from September to the next year's May.
            // If the month is Sep (9) or later, use the current year.
            // If the month is Jan (1) to Aug (8), assume it's next year.
            let year = currentYear;
            if (month < 9) {
                year = currentYear + 1;
            }

            const hour = parseInt(timeParts[0], 10);
            const minute = parseInt(timeParts[1], 10);
            
            // Use Date.UTC for consistent time handling
            const dateObject = new Date(Date.UTC(year, month - 1, day, hour, minute));
            if (!isNaN(dateObject.getTime())) {
              matchTimestamp = admin.firestore.Timestamp.fromDate(dateObject);
            }
          }
        } catch (e) {
          console.warn(`Could not parse date for match ${matchId}. Error: ${e.message}`);
        }
      }

      const newMatchData = {
        matchId: match.matchid,
        seriesName: match.seriename || 'Unknown Series',
        homeTeamName: match.home || 'TBD',
        visitorTeamName: match.visitors || 'TBD',
        venue: match.sporthall || 'N/A',
        matchDate: matchTimestamp,
        status: status,
        score: match.match_score || null,
        sets: match.match_sets || null,
        // Include main scores at the top level for easy comparison
        scoreHome: liveScoreHome,
        scoreVisitors: liveScoreVisitors,
      };

      if (status === 'Live') {
        newMatchData.liveData = {
          // Use the already calculated normalized scores
          scoreHome: liveScoreHome,
          scoreVisitors: liveScoreVisitors,
          set1: `${match.score_set1home || 0}-${match.score_set1visitors || 0}`,
          set2: `${match.score_set2home || 0}-${match.score_set2visitors || 0}`,
          set3: `${match.score_set3home || 0}-${match.score_set3visitors || 0}`,
          set4: `${match.score_set4home || 0}-${match.score_set4visitors || 0}`,
          set5: `${match.score_set5home || 0}-${match.score_set5visitors || 0}`,
        };
      }

      // 2. Compare the new match state with the cached state
      const oldMatchData = matchesCache.get(matchId);
      
      // Helper: Normalize cache data for comparison to handle missing fields (deleted in previous cleanups)
      // and Timestamp objects which require comparison by value (milliseconds).
      let comparableOldData = oldMatchData ? { ...oldMatchData } : null;

      if (comparableOldData) {
        // If scores were deleted for an 'Upcoming' match (old status was not Live/Finished), 
        // they will be undefined in the cache. Normalize to 0 for consistent comparison 
        // with the new API data (where they are 0).
        if (comparableOldData.scoreHome === undefined) {
          comparableOldData.scoreHome = 0;
        }
        if (comparableOldData.scoreVisitors === undefined) {
          comparableOldData.scoreVisitors = 0;
        }

        // Normalize Timestamp object from cache to milliseconds for stable comparison
        if (comparableOldData.matchDate instanceof admin.firestore.Timestamp) {
          comparableOldData.matchDate = comparableOldData.matchDate.toDate().getTime();
        }
      }
      
      // Normalize new match date to milliseconds for comparison
      const newMatchDateMs = newMatchData.matchDate ? newMatchData.matchDate.toDate().getTime() : null;
      
      let hasChanged = !comparableOldData ||
                       comparableOldData.status !== newMatchData.status ||
                       comparableOldData.score !== newMatchData.score ||
                       comparableOldData.sets !== newMatchData.sets ||
                       // Check the main scores against normalized old scores
                       comparableOldData.scoreHome !== newMatchData.scoreHome || 
                       comparableOldData.scoreVisitors !== newMatchData.scoreVisitors ||
                       // Compare dates by millisecond value
                       comparableOldData.matchDate !== newMatchDateMs ||
                       // Use stringify for the set scores within the liveData object
                       JSON.stringify(comparableOldData.liveData) !== JSON.stringify(newMatchData.liveData);

      // 3. If changed, add to the batch write
      if (hasChanged) {
        writeCounter++;
        const matchRef = db.collection('matches').doc(matchId);
        newMatchData.lastUpdated = admin.firestore.FieldValue.serverTimestamp();
        
        // Remove the top-level score fields if they were 0 for clean data, 
        // but keep them for 'Live' or 'Finished' status.
        if (newMatchData.status !== 'Live' && newMatchData.status !== 'Finished') {
            delete newMatchData.scoreHome;
            delete newMatchData.scoreVisitors;
            delete newMatchData.liveData; // Ensure liveData is removed if status is not Live/Finished
        } else if (newMatchData.status === 'Finished') {
            delete newMatchData.liveData; // Remove live data once status is Final
        }

        batch.set(matchRef, newMatchData, { merge: true });
      }

      // 4. ALWAYS update the cache with the latest version for the next comparison
      // IMPORTANT: If 'hasChanged' was false, we use the original (possibly cleaned) old data
      // to ensure we aren't caching a raw object that will trigger a write next time.
      if (hasChanged) {
          // If changed, cache the *cleaned* version we wrote to the DB
          matchesCache.set(matchId, newMatchData);
      } else if (oldMatchData) {
          // If NO change, we update the cache to ensure the stored object has the
          // latest structure for the next comparison (e.g., if matchDate changed but status didn't)
          // Since the status didn't change, the structure should be stable, so just re-cache the old object.
          // This prevents memory issues if the oldMatchData structure relies on non-primitives (like Date/Timestamp).
          // We will rely on the normalization logic above to handle comparison.
          // For simplicity and to avoid mutation, we do nothing if it hasn't changed.
      }


      // Collect unique series and teams
      if (newMatchData.seriesName) uniqueSeries.add(newMatchData.seriesName);
      if (newMatchData.homeTeamName !== 'TBD') uniqueTeams.add({ name: newMatchData.homeTeamName, series: newMatchData.seriesName });
      if (newMatchData.visitorTeamName !== 'TBD') uniqueTeams.add({ name: newMatchData.visitorTeamName, series: newMatchData.seriesName });
    }

    // 5. Add NEW series to the batch
    for (const seriesName of uniqueSeries) {
      const seriesId = sanitizeDocId(seriesName);
      if (!existingSeriesIds.has(seriesId)) {
        const seriesRef = db.collection('series').doc(seriesId);
        batch.set(seriesRef, { name: seriesName });
        existingSeriesIds.add(seriesId); // Update cache
        writeCounter++;
      }
    }

    // 6. Add NEW teams to the batch
    for (const team of uniqueTeams) {
      const teamId = sanitizeDocId(team.name);
      // Check if team exists OR if we are processing a TBD team (which we skip above, but belt and suspenders)
      if (!existingTeamIds.has(teamId) && teamId !== 'tbd') {
        const teamRef = db.collection('teams').doc(teamId);
        batch.set(teamRef, { name: team.name, seriesName: team.series });
        existingTeamIds.add(teamId); // Update cache
        writeCounter++;
      }
    }
    
    // --- 7. Cleanup Live Matches that dropped off the API feed ---
    let cleanupCounter = 0;
    for (const liveMatchId of liveDbMatchIds) {
      if (!apiMatchIds.has(liveMatchId)) {
        // This match was 'Live' in DB but is not in the latest API feed. 
        // Assume it finished while the sync was down and finalize it.
        const matchRef = db.collection('matches').doc(liveMatchId);
        
        // Use an update to set the final status and remove old live data fields
        batch.update(matchRef, {
            status: 'Finished',
            // Set score to null/empty string to indicate API didn't provide a final result, 
            // but the match is definitely over. A subsequent sync when the API has the final 
            // score will overwrite this.
            score: null, 
            sets: null,
            liveData: admin.firestore.FieldValue.delete(), // Remove the liveData object
            lastUpdated: admin.firestore.FieldValue.serverTimestamp(),
            // Important: We don't overwrite scoreHome/scoreVisitors unless we have definitive final data.
            // Leaving them as they were might be better than setting to 0 if they reflect the final state.
        });
        cleanupCounter++;
        writeCounter++;
        // Remove from cache so next sync checks for a definitive final score if it returns
        matchesCache.delete(liveMatchId); 
      }
    }

    // 8. Commit the batch only if there are changes
    if (writeCounter > 0) {
      await batch.commit();
      firestoreLogger.logWrite(writeCounter);
      console.log(`[${new Date().toISOString()}] Sync successful! Wrote ${writeCounter} changes (including ${cleanupCounter} finalized live matches).`);
    } else {
      console.log(`[${new Date().toISOString()}] Sync complete. No changes detected.`);
    }

    firestoreLogger.printStats();

  } catch (error) {
    console.error(`[${new Date().toISOString()}] An error occurred during the sync process:`, error.message);
  }
};

/**
 * Main execution block. Caches existing data and then starts the scheduler.
 */
const startScheduler = async () => {
    // Load the cache first!
    await cacheExistingData(); 
    
    // Schedule the recurring job
    schedule.scheduleJob(config.SYNC_SCHEDULE, syncApiToFirestore);
    console.log(`Node.js server started. Data sync is scheduled to run based on SYNC_SCHEDULE.`);
    
    const nextRun = schedule.scheduledJobs[Object.keys(schedule.scheduledJobs)[0]]?.nextInvocation();
    if (nextRun) {
        console.log(`Next scheduled run at: ${nextRun}`);
    }
    
    // Run once on startup
    syncApiToFirestore();
};

startScheduler();
