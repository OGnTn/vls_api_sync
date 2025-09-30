import axios from 'axios';
import * as cheerio from 'cheerio';
import fs from 'fs';
import { db } from './firebase-admin.js';

/**
 * Sanitizes a string to be used as a Firestore document ID or a map key.
 * @param {string} name The string to sanitize.
 * @returns {string} The sanitized string.
 */
const sanitizeDocId = (name) => {
  if (!name) return '';
  // Also remove special characters that might be in panel titles
  return name.toLowerCase().replace(/[\s/.]/g, '-').replace(/&/g, 'and');
};

/**
 * Fetches HTML, scrapes team and series rankings, and updates Firestore or a local file.
 * This version implements the hybrid model:
 * 1. Updates a 'teams' collection where each doc contains all its rankings.
 * 2. Updates a 'series' collection where each doc contains the full ranking table for that series.
 * @param {string} outputTarget - Determines the output ('firestore' or 'file').
 */
async function scrapeRankings(outputTarget = 'firestore') {
  console.log(`[${new Date().toISOString()}] Starting to scrape team and series rankings...`);
  const url = 'https://www.volleybelgium.be/klassement/';
  const teamsMap = new Map();
  const seriesMap = new Map(); // Map to hold data for the 'series' collection

  try {
    const { data: html } = await axios.get(url);
    const $ = cheerio.load(html);

    $('div.panel.panel-default').each((i, panel) => {
      const panelTitle = $(panel).find('.panel-title').text().trim();
      if (!panelTitle) return;

      const sanitizedSeriesName = sanitizeDocId(panelTitle);
      const currentSeriesRanking = []; // Array to hold the ranking for the current series

      let tableBody = $(panel).find('.tab-pane.mainrank tbody');
      if (tableBody.length === 0) {
        tableBody = $(panel).find('.panel-body tbody');
      }

      tableBody.find('tr').each((j, row) => {
        const columns = $(row).find('td.hidden-xs');

        if (columns.length >= 11) {
          const teamName = $(columns).eq(1).text().trim();
          if (!teamName) return;

          const teamId = sanitizeDocId(teamName);

          const rankingData = {
            rank: $(columns).eq(0).text().trim(),
            points: parseInt($(columns).eq(2).text().trim(), 10) || 0,
            matchesPlayed: parseInt($(columns).eq(3).text().trim(), 10) || 0,
            wins3_0_3_1: parseInt($(columns).eq(4).text().trim(), 10) || 0,
            wins3_2: parseInt($(columns).eq(5).text().trim(), 10) || 0,
            losses3_1_3_0: parseInt($(columns).eq(6).text().trim(), 10) || 0,
            losses2_3: parseInt($(columns).eq(7).text().trim(), 10) || 0,
            setsWon: parseInt($(columns).eq(8).text().trim(), 10) || 0,
            setsLost: parseInt($(columns).eq(9).text().trim(), 10) || 0,
            forfaits: parseInt($(columns).eq(10).text().trim(), 10) || 0,
            lastUpdated: new Date()
          };
          
          // --- 1. Populate the teamsMap for the 'teams' collection ---
          if (!teamsMap.has(teamId)) {
            teamsMap.set(teamId, {
              name: teamName,
              rankings: {},
              seriesList: []
            });
          }
          const teamObject = teamsMap.get(teamId);
          teamObject.rankings[sanitizedSeriesName] = rankingData;
          if (!teamObject.seriesList.includes(sanitizedSeriesName)) {
            teamObject.seriesList.push(sanitizedSeriesName);
          }

          // --- 2. Populate the ranking table for the 'series' collection ---
          currentSeriesRanking.push({
            teamId,
            teamName,
            ...rankingData
          });
        }
      });
      
      // After processing all teams in a series, add its complete ranking table to the seriesMap.
      if (currentSeriesRanking.length > 0) {
        seriesMap.set(sanitizedSeriesName, {
          name: panelTitle,
          lastUpdated: new Date(),
          rankingTable: currentSeriesRanking
        });
      }
    });

    if (teamsMap.size > 0 || seriesMap.size > 0) {
      if (outputTarget === 'firestore') {
        const batch = db.batch();

        // Add team updates to the batch
        teamsMap.forEach((teamData, teamId) => {
          const teamRef = db.collection('teams').doc(teamId);
          batch.set(teamRef, teamData, { merge: true });
        });

        // Add series updates to the batch
        seriesMap.forEach((seriesData, seriesId) => {
          const seriesRef = db.collection('series').doc(seriesId);
          batch.set(seriesRef, seriesData, { merge: true });
        });

        await batch.commit();
        console.log(`[${new Date().toISOString()}] Successfully scraped and updated ${teamsMap.size} teams and ${seriesMap.size} series in Firestore.`);
      
      } else if (outputTarget === 'file') {
        const outputObject = {
          teams: Object.fromEntries(teamsMap),
          series: Object.fromEntries(seriesMap),
        };
        const filePath = 'rankings-and-series.json';
        fs.writeFileSync(filePath, JSON.stringify(outputObject, null, 2));
        console.log(`[${new Date().toISOString()}] Successfully scraped ${teamsMap.size} teams and ${seriesMap.size} series, saved to ${filePath}.`);
      }
    } else {
      console.log(`[${new Date().toISOString()}] Scraping complete. No data found or updated.`);
    }

  } catch (error) {
    console.error(`[${new Date().toISOString()}] An error occurred during the scraping process:`, error);
  }
}

// --- Main Execution ---
const args = process.argv.slice(2);
const outputArg = args.find(arg => arg.startsWith('--output='));
const outputTarget = outputArg ? outputArg.split('=')[1] : 'firestore';

if (outputTarget !== 'firestore' && outputTarget !== 'file') {
  console.error("Invalid output target. Please use '--output=firestore' or '--output=file'.");
} else {
  scrapeRankings(outputTarget);
}