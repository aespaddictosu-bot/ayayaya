import axios from "axios";
import dotenv from "dotenv";
dotenv.config();

// Discord Bot Token, Application ID, and User ID here
const discordAppToken = process.env.DISCORD_TOKEN;
const discordApplicationId = process.env.APP_ID;
const discordUserId = process.env.DISCORD_USER_ID;

const Battery_value = Number(process.env.BATTERY_VALUE);

const discordAPI = axios.create({
  baseURL: "https://discord.com/api/v10",
  headers: {
    "Authorization": "Bot " + discordAppToken,
  }
});

export async function patchIdentity(identity, discordUserId) {
  try {
    await discordAPI.patch(
      `/applications/${discordApplicationId}/users/${discordUserId}/identities/0/profile`,
      identity,
      {
        headers: {
          "Content-Type": "application/json"
        }
      }
    );
  } catch (error) {
    console.error(`ERROR Discord API Patch failed: ${error.message}`);
    if (error.response) {
      console.error(`ERROR Status: ${error.response.status} | Data:`, JSON.stringify(error.response.data, null, 2));
    }
    throw error;
  }
}

// ---- Shared state ----
// All loops read/write this single object and each re-patches a full
// snapshot of it, so fields never clobber each other.
const state = {
  batteryLevel: Battery_value,
  sessionActive: true,     // Session: Active / Inactive
  devicePaired: true,      // Device: Paired / Unpaired
  lastSyncLabel: "Just now" // Last Sync: Just now / 1 min ago / 2 min ago / 3 min ago
};

function buildPayload() {
  return {
    data: {
      dynamic: [
        { type: 1, name: "83", value: `${state.batteryLevel}%` },
        { type: 1, name: "Status", value: "Connected" },
        { type: 1, name: "Just now", value: state.lastSyncLabel },
        { type: 1, name: "Paired", value: state.devicePaired ? "Paired" : "Unpaired" },
        { type: 1, name: "Inactive", value: state.sessionActive ? "Active" : "Inactive" }
      ]
    }
  };
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// ---- Serialized patch queue ----
// Multiple independent loops (session / battery / last-sync) can each want
// to push an update at nearly the same moment. If we let those fire as
// separate concurrent HTTP requests, network jitter can make an OLDER
// request land at Discord AFTER a newer one, silently reverting fields
// (this is what was causing the battery/session flicker).
//
// This queue guarantees: only one PATCH in flight at a time, and if new
// triggers come in while one is in flight, they collapse into a single
// follow-up request using the freshest state (no stacking, no stale data).
let patchInFlight = false;
let patchQueued = false;

async function patchCurrentState() {
  if (patchInFlight) {
    patchQueued = true;
    return;
  }

  patchInFlight = true;
  do {
    patchQueued = false;
    try {
      await patchIdentity(buildPayload(), discordUserId);
    } catch (err) {
      // Already logged inside patchIdentity; keep loops alive.
    }
  } while (patchQueued);
  patchInFlight = false;
}

// Toggles Session Active/Inactive every 20 minutes.
// Device follows the session: Inactive -> Unpaired, Active -> Paired.
async function sessionToggleLoop() {
  const TOGGLE_INTERVAL_MS = 20 * 60 * 1000; // 20 minutes

  while (true) {
    await sleep(TOGGLE_INTERVAL_MS);
    state.sessionActive = !state.sessionActive;
    state.devicePaired = state.sessionActive; // tied together

    console.log(`Session is now ${state.sessionActive ? "Active" : "Inactive"} (Device: ${state.devicePaired ? "Paired" : "Unpaired"})`);
    await patchCurrentState();
  }
}

// Drains the battery 1% every 5 minutes, but pauses (no decrement, no patch)
// whenever the session is Inactive. Resumes automatically once Active again.
async function batteryDrainLoop() {
  const TICK_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes

  while (state.batteryLevel >= 0) {
    if (!state.sessionActive) {
      // Paused: wait, then re-check without draining or patching.
      await sleep(TICK_INTERVAL_MS);
      continue;
    }

    await patchCurrentState();
    state.batteryLevel--;

    await sleep(TICK_INTERVAL_MS);
  }

  // Battery fully drained: final disconnected state.
  state.sessionActive = false;
  state.devicePaired = false;
  await patchIdentity(
    {
      data: {
        dynamic: [
          { type: 1, name: "83", value: "0%" },
          { type: 1, name: "Status", value: "disconnected" },
          { type: 1, name: "Just now", value: state.lastSyncLabel },
          { type: 1, name: "Paired", value: "Not Paired" },
          { type: 1, name: "Inactive", value: "Inactive" }
        ]
      }
    },
    discordUserId
  );
}

// Independent loop: cycles the "Last Sync" label every 1 minute, regardless
// of session/battery state. Just now -> 1 min ago -> 2 min ago -> 3 min ago
// -> back to Just now, repeating.
async function lastSyncLoop() {
  const STEP_INTERVAL_MS = 1 * 60 * 1000; // 1 minute
  const labels = ["Just now", "1 min ago", "2 min ago", "3 min ago"];
  let i = 0;

  while (true) {
    await sleep(STEP_INTERVAL_MS);
    i = (i + 1) % labels.length;
    state.lastSyncLabel = labels[i];

    console.log(`Last Sync is now "${state.lastSyncLabel}"`);
    await patchCurrentState();
  }
}

// Kick off all three loops independently.
sessionToggleLoop();
batteryDrainLoop();
lastSyncLoop();
