import "dotenv/config";
import express from "express";
import cors from "cors";
import path from "path";
import { fileURLToPath } from "url";
import { ethers } from "ethers";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

const ABI = [
  "function currentTournamentId() view returns (uint256)",
  "function tournamentStartTime() view returns (uint256)",
  "function tournamentEndTime() view returns (uint256)",
  "function prizePools(uint256) view returns (uint256)",
  "function registeredCount(uint256) view returns (uint256)",
  "function hasPaidEntry(uint256, address) view returns (bool)",
  "function isDistributed(uint256) view returns (bool)",
  "function balanceOf(address owner) view returns (uint256)",
  "function getLeaderboard(uint256) view returns (tuple(address player, uint256 score, bytes32 sessionId)[])",
  "function requestSubmitScore(address _player, bytes32 _sessionId)",
  "function fulfillScore(uint256 _tournamentId, address _player, uint256 _score, bytes32 _sessionId)",
  "function distributePrizes()",
  "function scheduleNextRound(uint256 _nextStartTime, uint256 _durationSeconds)",
  "function overrideActiveWindowForDemo(uint256 _durationSeconds)",
  "event ScoreVerificationRequested(uint256 indexed tournamentId, address indexed player, bytes32 indexed sessionId)",
  "event ScoreFulfilled(uint256 indexed tournamentId, address indexed player, uint256 score, bytes32 sessionId)",
  "event PrizesDistributed(uint256 indexed tournamentId, uint256 totalDistributed, uint256 oracleFee, uint256 winnersCount)",
  "event ChampionBadgeMinted(uint256 indexed tournamentId, address indexed winner, uint256 indexed tokenId, uint256 rank)"
];

const rpcUrl = process.env.SEPOLIA_RPC_URL || "";
const oracleKey = process.env.ORACLE_PRIVATE_KEY || "";
const contractAddress = process.env.CONTRACT_ADDRESS || "";

const provider = rpcUrl ? new ethers.JsonRpcProvider(rpcUrl) : null;
if (provider) {
  provider.on("error", (err) => {
    addLog(`[RPC ERROR] ${err.message}`);
  });
}

const oracleWallet = provider && oracleKey ? new ethers.Wallet(oracleKey, provider) : null;
const contract =
  oracleWallet && ethers.isAddress(contractAddress)
    ? new ethers.Contract(contractAddress, ABI, oracleWallet)
    : null;

const activeGameSessions = new Map();
const verifiedScores = new Map();
const liveLogs = [];
let isSettling = false;

function addLog(message) {
  const entry = `[${new Date().toLocaleTimeString("id-ID")}] ${message}`;
  console.log(entry);
  liveLogs.unshift(entry);
  if (liveLogs.length > 40) liveLogs.pop();
}

function getNextDaily8AM_WIB() {
  const now = new Date();
  const wibOffset = 7 * 3600 * 1000;
  const wibNow = new Date(now.getTime() + wibOffset);
  const next8AM = new Date(Date.UTC(
    wibNow.getUTCFullYear(),
    wibNow.getUTCMonth(),
    wibNow.getUTCDate(),
    1, 0, 0
  ));
  if (next8AM.getTime() <= now.getTime()) {
    next8AM.setUTCDate(next8AM.getUTCDate() + 1);
  }
  return Math.floor(next8AM.getTime() / 1000);
}

app.get("/api/state", async (req, res) => {
  if (!contract) {
    return res.status(503).json({
      error: "Kontrak belum dikonfigurasi. Isi CONTRACT_ADDRESS di file .env.",
      logs: liveLogs
    });
  }
  try {
    const tId = Number(await contract.currentTournamentId());
    const startTime = Number(await contract.tournamentStartTime());
    const endTime = Number(await contract.tournamentEndTime());
    const regCount = Number(await contract.registeredCount(tId));
    const pool = ethers.formatEther(await contract.prizePools(tId));
    const board = await contract.getLeaderboard(tId);

    const enrichedBoard = await Promise.all(
      board.map(async (b) => {
        const nftCount = Number(await contract.balanceOf(b.player));
        return {
          player: b.player,
          score: Number(b.score),
          nftCount
        };
      })
    );

    res.json({
      contractAddress: process.env.CONTRACT_ADDRESS,
      tournamentId: tId,
      startTime,
      endTime,
      registeredCount: regCount,
      prizePool: pool,
      leaderboard: enrichedBoard,
      logs: liveLogs
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/start-game", async (req, res) => {
  if (!contract) {
    return res.status(503).json({ error: "Kontrak belum dikonfigurasi di .env." });
  }
  try {
    const { player } = req.body;
    if (!player || !ethers.isAddress(player)) {
      return res.status(400).json({ error: "Alamat wallet tidak valid. Hubungkan MetaMask terlebih dahulu." });
    }
    const tId = Number(await contract.currentTournamentId());
    const paid = await contract.hasPaidEntry(tId, player);
    if (!paid) {
      return res.status(400).json({ error: "Anda belum membayar entry fee 0.001 ETH di ronde ini." });
    }
    const sessionId = ethers.keccak256(
      ethers.toUtf8Bytes(`${player}-${tId}-${Date.now()}-${Math.random()}`)
    );
    activeGameSessions.set(sessionId, {
      player: player.toLowerCase(),
      startTime: Date.now()
    });
    addLog(`Sesi game dimulai untuk ${player.slice(0, 8)}... | Session: ${sessionId.slice(0, 10)}...`);
    res.json({ sessionId });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/finish-game", async (req, res) => {
  if (!contract) {
    return res.status(503).json({ error: "Kontrak belum dikonfigurasi di .env." });
  }
  try {
    const { player, sessionId, clicks } = req.body;
    const session = activeGameSessions.get(sessionId);

    if (!session || session.player !== player.toLowerCase()) {
      addLog(`[ANTI-CHEAT] Session ID tidak valid atau sudah dipakai dari ${player.slice(0, 8)}...`);
      return res.status(400).json({ error: "Session ID tidak valid atau sudah kedaluwarsa!" });
    }

    const elapsedSeconds = (Date.now() - session.startTime) / 1000;
    if (elapsedSeconds < 4.5 || clicks < 0 || clicks > 75) {
      activeGameSessions.delete(sessionId);
      addLog(`[ANTI-CHEAT] Skor mencurigakan ditolak (${clicks} klik dalam ${elapsedSeconds.toFixed(1)}s)`);
      return res.status(400).json({ error: "Anti-Cheat: Aktivitas tidak wajar terdeteksi!" });
    }

    const finalScore = clicks * 100;
    activeGameSessions.delete(sessionId);
    verifiedScores.set(sessionId, { player: player.toLowerCase(), score: finalScore });

    addLog(`Game Server memvalidasi skor ${finalScore} untuk ${player.slice(0, 8)}... Mengirim requestSubmitScore()...`);
    const tx = await contract.requestSubmitScore(player, sessionId);
    await tx.wait();
    addLog(`requestSubmitScore terkonfirmasi! Tx: ${tx.hash.slice(0, 12)}...`);

    res.json({ success: true, score: finalScore, sessionId });
  } catch (err) {
    addLog(`Gagal memproses skor: ${err.reason || err.message}`);
    res.status(500).json({ error: err.reason || err.message });
  }
});

app.post("/api/demo/open-now", async (req, res) => {
  if (!contract) {
    return res.status(503).json({ error: "Kontrak belum dikonfigurasi di .env." });
  }
  try {
    const requestedSec = Number(req.body?.durationSeconds);
    const durationSec = Number.isFinite(requestedSec) && requestedSec >= 60 && requestedSec <= 3600
      ? Math.floor(requestedSec)
      : 180;
    const label = durationSec % 60 === 0 ? `${durationSec / 60} menit` : `${durationSec} detik`;
    addLog(`Membuka jendela ronde aktif selama ${label} untuk simulasi...`);
    const tx = await contract.overrideActiveWindowForDemo(durationSec);
    await tx.wait();
    addLog(`Jadwal ronde aktif (${label}) dibuka! Tx: ${tx.hash.slice(0, 12)}...`);
    res.json({ success: true, txHash: tx.hash, durationSeconds: durationSec });
  } catch (err) {
    res.status(500).json({ error: err.reason || err.message });
  }
});

if (contract) {
  contract.on("ScoreVerificationRequested", async (tournamentId, player, sessionId) => {
    try {
      addLog(`[EVENT] ScoreVerificationRequested ditangkap untuk ${player.slice(0, 8)}...`);
      const record = verifiedScores.get(sessionId);
      if (!record || record.player !== player.toLowerCase()) {
        addLog(`[ORACLE REJECT] Data sessionId ${sessionId.slice(0, 10)}... tidak ditemukan!`);
        return;
      }

      addLog(`[ORACLE FULFILL] Mengirim skor ${record.score} ke Sepolia...`);
      const tx = await contract.fulfillScore(tournamentId, player, record.score, sessionId);
      await tx.wait();
      addLog(`[ORACLE SUKSES] Skor masuk Leaderboard! Tx: ${tx.hash.slice(0, 12)}...`);
    } catch (err) {
      addLog(`[ORACLE ERROR] ${err.reason || err.message}`);
    }
  });

  contract.on("ChampionBadgeMinted", (tournamentId, winner, tokenId, rank) => {
    addLog(`[NFT MINTED] Soulbound NFT #${tokenId} (Rank #${rank}) dicetak untuk ${winner.slice(0, 8)}...`);
  });

  setInterval(async () => {
    if (isSettling) return;
    try {
      const tId = Number(await contract.currentTournamentId());
      const endTime = Number(await contract.tournamentEndTime());
      const distributed = await contract.isDistributed(tId);
      const nowSec = Math.floor(Date.now() / 1000);

      if (nowSec >= endTime && !distributed) {
        isSettling = true;
        addLog(`[SCHEDULER] Waktu ronde #${tId} habis! Mengeksekusi distributePrizes() otomatis...`);
        const txDist = await contract.distributePrizes();
        await txDist.wait();
        addLog(`[DISTRIBUSI SUKSES] Hadiah & Soulbound NFT dibagikan! Tx: ${txDist.hash.slice(0, 12)}...`);

        const next8AM = getNextDaily8AM_WIB();
        addLog(`[SCHEDULER] Menjadwalkan ronde #${tId + 1} untuk besok 08.00-08.30 WIB...`);
        const txNext = await contract.scheduleNextRound(next8AM, 1800);
        await txNext.wait();
        addLog(`[RONDE BARU TERJADWAL] Ronde #${tId + 1} siap!`);
        isSettling = false;
      }
    } catch (err) {
      isSettling = false;
      addLog(`[SCHEDULER INFO] ${err.reason || err.message}`);
    }
  }, 10000);
}

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  addLog(`Server Oracle & Mini-Game berjalan di http://localhost:${PORT}`);
  if (contract) {
    addLog(`Terhubung ke kontrak: ${contractAddress}`);
  } else {
    addLog("[PERINGATAN] CONTRACT_ADDRESS belum valid/diisi di .env — endpoint kontrak dinonaktifkan sementara.");
  }
});