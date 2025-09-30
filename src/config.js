/**
 * Configuration for the data sync service.
 */
export const config = {
  // The URL of the public API to fetch live match data from.
  API_URL: 'https://livescore.volleyadmin2.be/update',

  // The schedule for how often to run the sync job.
  // This is a cron-style string. '*/2 * * * *' means "every 2 minutes".
  // You can adjust this as needed. For example, '* * * * *' would be every minute.
  SYNC_SCHEDULE: '* * * * *', 
};
