import express from 'express';
import cors from 'cors';
import { db, admin } from './firebase-admin.js';
import { fileURLToPath } from 'url';
import path from 'path';

const app = express();
const port = 3000;

// --- Middleware ---
app.use(cors()); // Enable Cross-Origin Resource Sharing
app.use(express.json());


// --- Helper Functions ---

/**
 * A list of fake team names for variety.
 */
const fakeTeams = [
    "Atomic Aces", "Blazing Spikers", "Crystal Comets", "Dynamo Diggers",
    "Eclipse Eagles", "Fusion Flames", "Galaxy Gladiators", "Hurricane Hitters",
    "Inferno Idols", "Jaguar Jumpers", "Kinetic Knights", "Lightning Leopards",
    "Meteor Mavericks", "Nebula Ninjas", "Orion Olympians", "Pulsar Panthers",
    "Quantum Questers", "Rocket Raiders", "Solar Slammers", "Titanium Tigers"
];

/**
 * Generates a random integer between two values, inclusive.
 * @param {number} min The minimum value.
 * @param {number} max The maximum value.
 * @returns {number} A random integer.
 */
const getRandomInt = (min, max) => {
    min = Math.ceil(min);
    max = Math.floor(max);
    return Math.floor(Math.random() * (max - min + 1)) + min;
};


// --- Core Match Management Functions ---

/**
 * Creates a new fake match and saves it to Firestore.
 * The match starts in the 'Upcoming' state.
 */
const createFakeMatch = async () => {
    try {
        const matchId = `fake-${Date.now()}`;
        const matchRef = db.collection('matches').doc(matchId);

        const homeTeamIndex = getRandomInt(0, fakeTeams.length - 1);
        let visitorTeamIndex = getRandomInt(0, fakeTeams.length - 1);
        while (visitorTeamIndex === homeTeamIndex) {
            visitorTeamIndex = getRandomInt(0, fakeTeams.length - 1);
        }

        const newMatchData = {
            matchId: matchId,
            seriesName: "Fake Series League",
            homeTeamName: fakeTeams[homeTeamIndex],
            visitorTeamName: fakeTeams[visitorTeamIndex],
            venue: "The Simulation Center",
            matchDate: admin.firestore.Timestamp.fromDate(new Date(Date.now() + 3600 * 1000)), // 1 hour from now
            status: 'Upcoming',
            score: null,
            sets: null,
            lastUpdated: admin.firestore.FieldValue.serverTimestamp(),
        };

        await matchRef.set(newMatchData);
        console.log(`Created fake match: ${matchId}`);
        return newMatchData;
    } catch (error) {
        console.error("Error creating fake match:", error);
        throw error;
    }
};

/**
 * Transitions a fake match to the 'Live' state.
 * @param {string} matchId The ID of the match to start.
 */
const startFakeMatch = async (matchId) => {
    try {
        const matchRef = db.collection('matches').doc(matchId);
        const updateData = {
            status: 'Live',
            scoreHome: 0,
            scoreVisitors: 0,
            liveData: {
                scoreHome: 0,
                scoreVisitors: 0,
                set1: "0-0",
                set2: "0-0",
                set3: "0-0",
                set4: "0-0",
                set5: "0-0",
            },
            lastUpdated: admin.firestore.FieldValue.serverTimestamp(),
        };
        await matchRef.update(updateData);
        const matchDoc = await matchRef.get();
        console.log(`Started fake match: ${matchId}`);
        return matchDoc.data();
    } catch (error) {
        console.error(`Error starting fake match ${matchId}:`, error);
        throw error;
    }
};

/**
 * Updates the score of a 'Live' fake match.
 * @param {string} matchId The ID of the match to update.
 */
const updateFakeMatchScore = async (matchId) => {
    try {
        const matchRef = db.collection('matches').doc(matchId);
        const matchDoc = await matchRef.get();
        if (!matchDoc.exists || matchDoc.data().status !== 'Live') {
            throw new Error('Match is not live or does not exist.');
        }

        let data = matchDoc.data();
        let { liveData } = data;
        let currentSet = 1;

        // Determine which set is currently being played
        while (currentSet <= 5) {
            const setKey = `set${currentSet}`;
            if (!liveData[setKey]) break;
            const scores = liveData[setKey].split('-').map(Number);
            const isSetFinished = (scores[0] >= 25 || scores[1] >= 25) && Math.abs(scores[0] - scores[1]) >= 2;
            if (!isSetFinished) break;
            currentSet++;
        }

        if (currentSet > 5) {
            console.log("Match seems to be over, finishing it.");
            return finishFakeMatch(matchId);
        }

        // Randomly decide which team gets the point
        const homeTeamScores = Math.random() > 0.5;
        const setKey = `set${currentSet}`;
        const setScores = liveData[setKey].split('-').map(Number);

        if (homeTeamScores) {
            setScores[0]++;
            liveData.scoreHome++;
        } else {
            setScores[1]++;
            liveData.scoreVisitors++;
        }
        liveData[setKey] = setScores.join('-');

        const updateData = {
            scoreHome: liveData.scoreHome,
            scoreVisitors: liveData.scoreVisitors,
            liveData,
            lastUpdated: admin.firestore.FieldValue.serverTimestamp(),
        };

        await matchRef.update(updateData);
        const updatedDoc = await matchRef.get();
        console.log(`Updated score for fake match: ${matchId}`);
        return updatedDoc.data();

    } catch (error) {
        console.error(`Error updating fake match score ${matchId}:`, error);
        throw error;
    }
};


/**
 * Transitions a fake match to the 'Finished' state.
 * @param {string} matchId The ID of the match to finish.
 */
const finishFakeMatch = async (matchId) => {
    try {
        const matchRef = db.collection('matches').doc(matchId);
        const matchDoc = await matchRef.get();
        if (!matchDoc.exists) throw new Error("Match not found");
        
        const liveData = matchDoc.data().liveData;
        let homeSetsWon = 0;
        let visitorSetsWon = 0;
        let setsString = '';

        if(liveData) {
            const sets = [];
            for(let i = 1; i<=5; i++){
                const setKey = `set${i}`;
                const setScore = liveData[setKey];
                if (setScore && setScore !== "0-0") {
                    sets.push(setScore);
                    const scores = setScore.split('-').map(Number);
                    if(scores[0] > scores[1]) homeSetsWon++;
                    if(scores[1] > scores[0]) visitorSetsWon++;
                }
            }
            setsString = sets.join(' ');
        } else {
            homeSetsWon = 3;
            visitorSetsWon = getRandomInt(0, 2);
            setsString = "25-20 25-18 25-22";
        }

        const updateData = {
            status: 'Finished',
            score: `${homeSetsWon}-${visitorSetsWon}`,
            sets: setsString,
            liveData: admin.firestore.FieldValue.delete(),
            scoreHome: admin.firestore.FieldValue.delete(),
            scoreVisitors: admin.firestore.FieldValue.delete(),
            lastUpdated: admin.firestore.FieldValue.serverTimestamp(),
        };

        await matchRef.update(updateData);
        const updatedDoc = await matchRef.get();
        console.log(`Finished fake match: ${matchId}`);
        return updatedDoc.data();
    } catch (error) {
        console.error(`Error finishing fake match ${matchId}:`, error);
        throw error;
    }
};

/**
 * Deletes a fake match from Firestore.
 * @param {string} matchId The ID of the match to delete.
 */
const deleteFakeMatch = async (matchId) => {
    try {
        const matchRef = db.collection('matches').doc(matchId);
        await matchRef.delete();
        console.log(`Deleted fake match: ${matchId}`);
        return { matchId, status: 'Deleted' };
    } catch (error) {
        console.error(`Error deleting fake match ${matchId}:`, error);
        throw error;
    }
};


// --- API Endpoints ---

// Serve the admin UI file
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'admin.html'));
});


app.post('/create', async (req, res) => {
    try {
        const match = await createFakeMatch();
        res.status(201).json(match);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.post('/start/:id', async (req, res) => {
    try {
        const result = await startFakeMatch(req.params.id);
        res.json(result);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.post('/update/:id', async (req, res) => {
    try {
        const result = await updateFakeMatchScore(req.params.id);
        res.json(result);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.post('/finish/:id', async (req, res) => {
    try {
        const result = await finishFakeMatch(req.params.id);
        res.json(result);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.delete('/delete/:id', async (req, res) => {
    try {
        const result = await deleteFakeMatch(req.params.id);
        res.json(result);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});


// --- Server Start ---
app.listen(port, () => {
    console.log(`Fake Match Generator UI available at http://localhost:${port}`);
});

