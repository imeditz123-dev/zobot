// Live health status for the /health page (watched by an outside uptime monitor).
// index.js records each bot cycle; server.js turns this into OK / DOWN.
export const health = {
  startedAt: Date.now(),
  cycleStartedAt: null,   // set while a cycle is running
  lastOkAt: null,         // last cycle that finished without throwing (Supabase + Fanvue both worked)
  lastErrAt: null,
  lastErr: null,
};
