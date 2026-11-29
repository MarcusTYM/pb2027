const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const fs = require('fs');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const PORT = process.env.PORT || 3000;
const HOST_PIN = process.env.HOST_PIN || '2026';
const DATA_FILE = path.join(__dirname, 'tournament-team-data.json');

app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json());

// Route shortcuts
app.get('/host', (req, res) => res.sendFile(path.join(__dirname, 'public', 'host.html')));
app.get('/spectator', (req, res) => res.sendFile(path.join(__dirname, 'public', 'spectator.html')));
app.get('/timeslot', (req, res) => res.sendFile(path.join(__dirname, 'public', 'timeslot.html')));
app.get('/referee', (req, res) => res.sendFile(path.join(__dirname, 'public', 'referee.html')));

// Default State
let state = {
  configured: false,
  config: {
    title: 'Sanmina Team Pickleball Challenge 2026',
    numTeams: 4,
    pairsPerTeam: 5,
    courts: [4, 5, 6]
  },
  teams: [],
  ties: [],
  activeCourts: {}
};

// Load saved state if exists
if (fs.existsSync(DATA_FILE)) {
  try {
    const saved = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    state = { ...state, ...saved };
  } catch (err) {
    console.error('Failed to load saved state:', err);
  }
}

function saveState() {
  try {
    fs.writeFileSync(DATA_FILE, JSON.stringify(state, null, 2));
  } catch (err) {
    console.error('Failed to save state:', err);
  }
}

// Generate Round-Robin Team Ties & Sub-Matches
function generateRoundRobinTies(teams, pairsPerTeam) {
  const n = teams.length;
  const list = [...teams];
  if (n % 2 !== 0) list.push(null); // Bye if odd number of teams

  const numRounds = list.length - 1;
  const half = list.length / 2;
  const ties = [];
  let tieCounter = 1;

  for (let round = 0; round < numRounds; round++) {
    for (let i = 0; i < half; i++) {
      const tA = list[i];
      const tB = list[list.length - 1 - i];
      if (tA && tB) {
        const subMatches = [];
        for (let p = 0; p < pairsPerTeam; p++) {
          subMatches.push({
            subId: `T${tieCounter}-P${p + 1}`,
            tieId: `T${tieCounter}`,
            round: round + 1,
            pairIndex: p + 1,
            pairLabel: `Pair ${p + 1}`,
            teamAId: tA.id,
            teamBId: tB.id,
            teamAName: tA.name,
            teamBName: tB.name,
            pairA: tA.pairs[p] || `Pair ${p + 1}`,
            pairB: tB.pairs[p] || `Pair ${p + 1}`,
            scoreA: 0,
            scoreB: 0,
            status: 'pending', // pending | live | completed
            courtId: null,
            winnerTeamId: null,
            duration: ''
          });
        }

        ties.push({
          id: `T${tieCounter}`,
          round: round + 1,
          teamAId: tA.id,
          teamBId: tB.id,
          teamAName: tA.name,
          teamBName: tB.name,
          matchesWonA: 0,
          matchesWonB: 0,
          pointsA: 0,
          pointsB: 0,
          status: 'pending', // pending | in_progress | completed
          winnerTeamId: null,
          subMatches
        });
        tieCounter++;
      }
    }
    // Rotate teams (keep index 0 fixed)
    const last = list.pop();
    list.splice(1, 0, last);
  }

  return ties;
}

// Recalculate all Tie totals & Team Standings
function recalculateStandings() {
  if (!state.configured) return;

  const teamStats = {};
  state.teams.forEach(t => {
    teamStats[t.id] = {
      ...t,
      tiesPlayed: 0,
      tieWins: 0,
      tieLosses: 0,
      subWins: 0,
      subLosses: 0,
      pointsFor: 0,
      pointsAgainst: 0,
      pointsDiff: 0
    };
  });

  state.ties.forEach(tie => {
    let mWonA = 0;
    let mWonB = 0;
    let ptsA = 0;
    let ptsB = 0;
    let completedCount = 0;
    let liveCount = 0;

    tie.subMatches.forEach(sm => {
      // Sync latest team/pair names in case roster was edited
      const tA = teamStats[tie.teamAId];
      const tB = teamStats[tie.teamBId];
      if (tA) {
        sm.teamAName = tA.name;
        sm.pairA = tA.pairs[sm.pairIndex - 1] || sm.pairA;
      }
      if (tB) {
        sm.teamBName = tB.name;
        sm.pairB = tB.pairs[sm.pairIndex - 1] || sm.pairB;
      }

      const sA = Number(sm.scoreA || 0);
      const sB = Number(sm.scoreB || 0);
      ptsA += sA;
      ptsB += sB;

      if (sm.status === 'completed') {
        completedCount++;
        if (sA > sB) {
          mWonA++;
          sm.winnerTeamId = tie.teamAId;
        } else if (sB > sA) {
          mWonB++;
          sm.winnerTeamId = tie.teamBId;
        }
      } else if (sm.status === 'live') {
        liveCount++;
      }
    });

    tie.teamAName = teamStats[tie.teamAId]?.name || tie.teamAName;
    tie.teamBName = teamStats[tie.teamBId]?.name || tie.teamBName;
    tie.matchesWonA = mWonA;
    tie.matchesWonB = mWonB;
    tie.pointsA = ptsA;
    tie.pointsB = ptsB;

    const totalSubs = tie.subMatches.length;
    if (completedCount === totalSubs && totalSubs > 0) {
      tie.status = 'completed';
      if (mWonA > mWonB) tie.winnerTeamId = tie.teamAId;
      else if (mWonB > mWonA) tie.winnerTeamId = tie.teamBId;
      else tie.winnerTeamId = ptsA >= ptsB ? tie.teamAId : tie.teamBId; // Cumulative points fallback
    } else if (completedCount > 0 || liveCount > 0) {
      tie.status = 'in_progress';
      tie.winnerTeamId = null;
    } else {
      tie.status = 'pending';
      tie.winnerTeamId = null;
    }

    // Add to team aggregates
    if (teamStats[tie.teamAId] && teamStats[tie.teamBId]) {
      teamStats[tie.teamAId].subWins += mWonA;
      teamStats[tie.teamAId].subLosses += mWonB;
      teamStats[tie.teamAId].pointsFor += ptsA;
      teamStats[tie.teamAId].pointsAgainst += ptsB;

      teamStats[tie.teamBId].subWins += mWonB;
      teamStats[tie.teamBId].subLosses += mWonA;
      teamStats[tie.teamBId].pointsFor += ptsB;
      teamStats[tie.teamBId].pointsAgainst += ptsA;

      if (tie.status === 'completed') {
        teamStats[tie.teamAId].tiesPlayed++;
        teamStats[tie.teamBId].tiesPlayed++;
        if (tie.winnerTeamId === tie.teamAId) {
          teamStats[tie.teamAId].tieWins++;
          teamStats[tie.teamBId].tieLosses++;
        } else if (tie.winnerTeamId === tie.teamBId) {
          teamStats[tie.teamBId].tieWins++;
          teamStats[tie.teamAId].tieLosses++;
        }
      }
    }
  });

  state.teams = Object.values(teamStats).map(t => ({
    ...t,
    pointsDiff: t.pointsFor - t.pointsAgainst
  }));
}

function broadcastState() {
  recalculateStandings();
  saveState();
  io.emit('stateUpdated', state);
}

io.on('connection', (socket) => {
  socket.emit('initData', state);

  // Verify Host PIN
  socket.on('verifyPin', (pin, callback) => {
    if (String(pin).trim() === String(HOST_PIN)) {
      callback({ ok: true });
    } else {
      callback({ ok: false, error: 'Invalid Host PIN' });
    }
  });

  // Initial Setup or Full Regeneration
  socket.on('setupTournament', ({ pin, config, teams }, callback) => {
    if (String(pin).trim() !== String(HOST_PIN)) return callback?.({ ok: false, error: 'Unauthorized' });

    state.config = {
      title: config.title || 'Sanmina Team Pickleball Challenge 2026',
      numTeams: Number(config.numTeams) || 4,
      pairsPerTeam: Number(config.pairsPerTeam) || 5,
      courts: config.courts && config.courts.length ? config.courts.map(Number) : [4, 5, 6]
    };

    state.teams = teams.map((t, idx) => ({
      id: `TEAM_${idx + 1}`,
      name: t.name.trim() || `Team ${idx + 1}`,
      pairs: t.pairs.map((p, pIdx) => p.trim() || `Player ${pIdx * 2 + 1} / Player ${pIdx * 2 + 2}`)
    }));

    state.activeCourts = {};
    state.config.courts.forEach(cId => {
      state.activeCourts[cId] = null;
    });

    state.ties = generateRoundRobinTies(state.teams, state.config.pairsPerTeam);
    state.configured = true;

    broadcastState();
    callback?.({ ok: true });
  });

  // Update Team & Player Names without resetting matches
  socket.on('updateRosterOnly', ({ pin, title, teams }, callback) => {
    if (String(pin).trim() !== String(HOST_PIN)) return callback?.({ ok: false, error: 'Unauthorized' });

    if (title) state.config.title = title.trim();
    teams.forEach((updatedTeam, idx) => {
      if (state.teams[idx]) {
        state.teams[idx].name = updatedTeam.name.trim() || state.teams[idx].name;
        state.teams[idx].pairs = updatedTeam.pairs.map((p, pIdx) => p.trim() || state.teams[idx].pairs[pIdx]);
      }
    });

    // Update active courts display names
    Object.keys(state.activeCourts).forEach(cId => {
      const ac = state.activeCourts[cId];
      if (ac) {
        const tA = state.teams.find(t => t.id === ac.teamAId);
        const tB = state.teams.find(t => t.id === ac.teamBId);
        if (tA) {
          ac.teamAName = tA.name;
          ac.pairA = tA.pairs[ac.pairIndex - 1] || ac.pairA;
        }
        if (tB) {
          ac.teamBName = tB.name;
          ac.pairB = tB.pairs[ac.pairIndex - 1] || ac.pairB;
        }
      }
    });

    broadcastState();
    callback?.({ ok: true });
  });

  // Assign Sub-Match to Court
  socket.on('assignCourt', ({ pin, courtId, tieId, subId }, callback) => {
    if (String(pin).trim() !== String(HOST_PIN)) return callback?.({ ok: false, error: 'Unauthorized' });

    const tie = state.ties.find(t => t.id === tieId);
    if (!tie) return callback?.({ ok: false, error: 'Tie not found' });

    const sub = tie.subMatches.find(s => s.subId === subId);
    if (!sub) return callback?.({ ok: false, error: 'Match not found' });

    // Free previous court if this sub-match was already on another court
    Object.keys(state.activeCourts).forEach(c => {
      if (state.activeCourts[c]?.subId === subId) {
        state.activeCourts[c] = null;
      }
    });

    sub.status = 'live';
    sub.courtId = Number(courtId);

    state.activeCourts[courtId] = {
      courtId: Number(courtId),
      tieId: tie.id,
      subId: sub.subId,
      round: tie.round,
      pairIndex: sub.pairIndex,
      pairLabel: sub.pairLabel,
      teamAId: sub.teamAId,
      teamBId: sub.teamBId,
      teamAName: sub.teamAName,
      teamBName: sub.teamBName,
      pairA: sub.pairA,
      pairB: sub.pairB,
      scoreA: sub.scoreA || 0,
      scoreB: sub.scoreB || 0,
      isPaused: false,
      elapsedTime: 0,
      startedAt: Date.now()
    };

    broadcastState();
    callback?.({ ok: true });
  });

  // Live Score Update (Host or Referee)
  socket.on('updateCourtScore', ({ courtId, scoreA, scoreB }) => {
    const ac = state.activeCourts[courtId];
    if (!ac) return;

    ac.scoreA = Math.max(0, Number(scoreA));
    ac.scoreB = Math.max(0, Number(scoreB));

    const tie = state.ties.find(t => t.id === ac.tieId);
    const sub = tie?.subMatches.find(s => s.subId === ac.subId);
    if (sub) {
      sub.scoreA = ac.scoreA;
      sub.scoreB = ac.scoreB;
    }

    recalculateStandings();
    saveState();
    io.emit('scoreUpdated', { courtId: Number(courtId), scoreA: ac.scoreA, scoreB: ac.scoreB });
    io.emit('stateUpdated', state);
  });

  // Swap Left/Right Sides (Teams, Pairs, and Scores) on Active Court
  socket.on('swapCourtSides', ({ courtId }) => {
    const ac = state.activeCourts[courtId];
    if (!ac) return;

    [ac.teamAId, ac.teamBId] = [ac.teamBId, ac.teamAId];
    [ac.teamAName, ac.teamBName] = [ac.teamBName, ac.teamAName];
    [ac.pairA, ac.pairB] = [ac.pairB, ac.pairA];
    [ac.scoreA, ac.scoreB] = [ac.scoreB, ac.scoreA];

    const tie = state.ties.find(t => t.id === ac.tieId);
    const sub = tie?.subMatches.find(s => s.subId === ac.subId);
    if (sub) {
      [sub.pairA, sub.pairB] = [sub.pairB, sub.pairA];
      [sub.scoreA, sub.scoreB] = [sub.scoreB, sub.scoreA];
    }

    recalculateStandings();
    saveState();
    io.emit('stateUpdated', state);
  });

  // Timer Pause / Resume
  socket.on('toggleCourtTimer', ({ courtId }) => {
    const ac = state.activeCourts[courtId];
    if (!ac) return;

    if (ac.isPaused) {
      ac.isPaused = false;
      ac.startedAt = Date.now();
    } else {
      ac.isPaused = true;
      if (ac.startedAt) {
        ac.elapsedTime += Math.floor((Date.now() - ac.startedAt) / 1000);
        ac.startedAt = null;
      }
    }
    broadcastState();
  });

  // Finish Match on Court
  socket.on('finishCourtMatch', ({ courtId }) => {
    const ac = state.activeCourts[courtId];
    if (!ac) return;

    let totalSecs = ac.elapsedTime || 0;
    if (!ac.isPaused && ac.startedAt) {
      totalSecs += Math.floor((Date.now() - ac.startedAt) / 1000);
    }
    const mins = Math.max(1, Math.round(totalSecs / 60));

    const tie = state.ties.find(t => t.id === ac.tieId);
    const sub = tie?.subMatches.find(s => s.subId === ac.subId);
    if (sub) {
      sub.scoreA = ac.scoreA;
      sub.scoreB = ac.scoreB;
      sub.status = 'completed';
      sub.courtId = null;
      sub.duration = `${mins} mins`;
    }

    state.activeCourts[courtId] = null;
    broadcastState();
  });

  // Clear Court without completing
  socket.on('clearCourt', ({ pin, courtId }) => {
    if (String(pin).trim() !== String(HOST_PIN)) return;
    const ac = state.activeCourts[courtId];
    if (ac) {
      const tie = state.ties.find(t => t.id === ac.tieId);
      const sub = tie?.subMatches.find(s => s.subId === ac.subId);
      if (sub && sub.status === 'live') {
        sub.status = 'pending';
        sub.courtId = null;
      }
      state.activeCourts[courtId] = null;
      broadcastState();
    }
  });

  // Direct Host Override Edit for any Sub-Match
  socket.on('editSubMatchDirect', ({ pin, tieId, subId, scoreA, scoreB, status }, callback) => {
    if (String(pin).trim() !== String(HOST_PIN)) return callback?.({ ok: false, error: 'Unauthorized' });

    const tie = state.ties.find(t => t.id === tieId);
    const sub = tie?.subMatches.find(s => s.subId === subId);
    if (!sub) return callback?.({ ok: false, error: 'Match not found' });

    sub.scoreA = Math.max(0, Number(scoreA));
    sub.scoreB = Math.max(0, Number(scoreB));
    sub.status = status;

    // Sync if currently live on court
    Object.keys(state.activeCourts).forEach(cId => {
      if (state.activeCourts[cId]?.subId === subId) {
        if (status === 'completed' || status === 'pending') {
          state.activeCourts[cId] = null;
          sub.courtId = null;
        } else {
          state.activeCourts[cId].scoreA = sub.scoreA;
          state.activeCourts[cId].scoreB = sub.scoreB;
        }
      }
    });

    broadcastState();
    callback?.({ ok: true });
  });

  // Full Reset back to Step 1
  socket.on('resetTournament', ({ pin }, callback) => {
    if (String(pin).trim() !== String(HOST_PIN)) return callback?.({ ok: false, error: 'Unauthorized' });

    state = {
      configured: false,
      config: {
        title: 'Sanmina Team Pickleball Challenge 2026',
        numTeams: 4,
        pairsPerTeam: 5,
        courts: [4, 5, 6]
      },
      teams: [],
      ties: [],
      activeCourts: {}
    };

    broadcastState();
    callback?.({ ok: true });
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Team Pickleball Server running on port ${PORT}`);
});