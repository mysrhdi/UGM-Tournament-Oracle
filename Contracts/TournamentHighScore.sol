// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import "@openzeppelin/contracts/access/Ownable.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

contract TournamentHighScore is ERC721, Ownable, ReentrancyGuard {
    address public oracleAddress;
    uint256 public currentTournamentId = 1;
    uint256 public constant ENTRY_FEE = 0.001 ether;
    uint256 public constant MAX_PLAYERS = 50;
    uint256 public constant MAX_WINNERS = 10;
    uint256 public tournamentStartTime;
    uint256 public tournamentEndTime;
    uint256 private _nextTokenId = 1;

    struct PlayerScore {
        address player;
        uint256 score;
        bytes32 sessionId;
    }

    struct ChampionBadge {
        uint256 tournamentId;
        uint256 rank;
        uint256 score;
    }

    mapping(uint256 => uint256) public prizePools;
    mapping(uint256 => mapping(address => bool)) public hasPaidEntry;
    mapping(uint256 => uint256) public registeredCount;
    mapping(uint256 => PlayerScore[]) public tournamentLeaderboards;
    mapping(bytes32 => bool) public usedSessionIds;
    mapping(uint256 => bool) public isDistributed;
    mapping(uint256 => ChampionBadge) public badgeDetails;

    event PlayerJoined(uint256 indexed tournamentId, address indexed player, uint256 poolTotal);
    event ScoreVerificationRequested(uint256 indexed tournamentId, address indexed player, bytes32 indexed sessionId);
    event ScoreFulfilled(uint256 indexed tournamentId, address indexed player, uint256 score, bytes32 sessionId);
    event PrizesDistributed(uint256 indexed tournamentId, uint256 totalDistributed, uint256 oracleFee, uint256 winnersCount);
    event ChampionBadgeMinted(uint256 indexed tournamentId, address indexed winner, uint256 indexed tokenId, uint256 rank);
    event RoundScheduled(uint256 indexed tournamentId, uint256 startTime, uint256 endTime);

    modifier onlyOracle() {
        require(msg.sender == oracleAddress, "Akses ditolak: Pemanggil bukan Oracle resmi");
        _;
    }

    constructor(address _oracleAddress, uint256 _startTime, uint256 _durationSeconds)
        ERC721("UGM Tournament Champion", "UGMTC")
        Ownable(msg.sender)
    {
        require(_oracleAddress != address(0), "Alamat Oracle tidak valid");
        oracleAddress = _oracleAddress;
        tournamentStartTime = _startTime;
        tournamentEndTime = _startTime + _durationSeconds;
        emit RoundScheduled(currentTournamentId, tournamentStartTime, tournamentEndTime);
    }

    function joinTournament() external payable {
        require(block.timestamp >= tournamentStartTime, "Turnamen belum dibuka (Jadwal 08.00 WIB)");
        require(block.timestamp < tournamentEndTime, "Ronde turnamen hari ini sudah ditutup");
        require(msg.value == ENTRY_FEE, "Entry fee harus tepat 0.001 ETH");
        require(!hasPaidEntry[currentTournamentId][msg.sender], "Pemain sudah terdaftar di ronde ini");
        require(registeredCount[currentTournamentId] < MAX_PLAYERS, "Kuota peserta ronde penuh (Maks 50)");

        hasPaidEntry[currentTournamentId][msg.sender] = true;
        registeredCount[currentTournamentId]++;
        prizePools[currentTournamentId] += msg.value;

        emit PlayerJoined(currentTournamentId, msg.sender, prizePools[currentTournamentId]);
    }

    function requestSubmitScore(address _player, bytes32 _sessionId) external onlyOracle {
        require(block.timestamp >= tournamentStartTime && block.timestamp < tournamentEndTime, "Di luar jam aktif ronde");
        require(hasPaidEntry[currentTournamentId][_player], "Pemain belum membayar entry fee");
        require(!usedSessionIds[_sessionId], "Session ID sudah digunakan (data basi/replay)");

        emit ScoreVerificationRequested(currentTournamentId, _player, _sessionId);
    }

    function fulfillScore(
        uint256 _tournamentId,
        address _player,
        uint256 _score,
        bytes32 _sessionId
    ) external onlyOracle {
        require(_tournamentId == currentTournamentId, "ID turnamen tidak sesuai");
        require(!isDistributed[_tournamentId], "Hadiah ronde ini sudah dibagikan");
        require(!usedSessionIds[_sessionId], "Session ID sudah diproses (replay ditolak)");
        require(_score > 0, "Skor tidak valid");

        usedSessionIds[_sessionId] = true;
        _updateLeaderboard(_tournamentId, _player, _score, _sessionId);

        emit ScoreFulfilled(_tournamentId, _player, _score, _sessionId);
    }

    function _updateLeaderboard(
        uint256 _tournamentId,
        address _player,
        uint256 _score,
        bytes32 _sessionId
    ) internal {
        PlayerScore[] storage board = tournamentLeaderboards[_tournamentId];

        for (uint256 i = 0; i < board.length; i++) {
            if (board[i].player == _player) {
                if (_score > board[i].score) {
                    board[i].score = _score;
                    board[i].sessionId = _sessionId;
                    _sortBoard(board);
                }
                return;
            }
        }

        board.push(PlayerScore(_player, _score, _sessionId));
        _sortBoard(board);
    }

    function _sortBoard(PlayerScore[] storage board) internal {
        for (uint256 i = board.length - 1; i > 0; i--) {
            if (board[i].score > board[i - 1].score) {
                PlayerScore memory temp = board[i];
                board[i] = board[i - 1];
                board[i - 1] = temp;
            } else {
                break;
            }
        }
    }

    function distributePrizes() external onlyOracle nonReentrant {
        uint256 tId = currentTournamentId;
        require(block.timestamp >= tournamentEndTime, "Waktu ronde belum habis");
        require(!isDistributed[tId], "Hadiah ronde ini sudah didistribusikan");

        isDistributed[tId] = true;
        uint256 totalPool = prizePools[tId];
        PlayerScore[] storage board = tournamentLeaderboards[tId];
        uint256 n = board.length;

        uint256 oracleFee = (totalPool * 500) / 10000;
        uint256 playerPool = totalPool - oracleFee;
        uint256 totalDistributed = 0;
        uint256 winnerCount = n < MAX_WINNERS ? n : MAX_WINNERS;

        if (winnerCount > 0 && playerPool > 0) {
            uint256 totalWeight = (winnerCount * (winnerCount + 1)) / 2;

            for (uint256 i = 0; i < winnerCount; i++) {
                uint256 weight = winnerCount - i;
                uint256 reward = (playerPool * weight) / totalWeight;
                totalDistributed += reward;

                (bool sent, ) = payable(board[i].player).call{value: reward}("");
                require(sent, "Gagal transfer hadiah ke pemenang");

                if (i < 3) {
                    uint256 tokenId = _nextTokenId++;
                    badgeDetails[tokenId] = ChampionBadge(tId, i + 1, board[i].score);
                    _safeMint(board[i].player, tokenId);
                    emit ChampionBadgeMinted(tId, board[i].player, tokenId, i + 1);
                }
            }
        }

        uint256 remainingBalance = address(this).balance;
        if (remainingBalance > 0) {
            (bool sentOracle, ) = payable(oracleAddress).call{value: remainingBalance}("");
            require(sentOracle, "Gagal transfer fee Oracle");
        }

        emit PrizesDistributed(tId, totalDistributed, remainingBalance, winnerCount);
    }

    function scheduleNextRound(uint256 _nextStartTime, uint256 _durationSeconds) external onlyOracle {
        require(isDistributed[currentTournamentId], "Ronde sebelumnya belum ditutup");
        currentTournamentId++;
        tournamentStartTime = _nextStartTime;
        tournamentEndTime = _nextStartTime + _durationSeconds;
        emit RoundScheduled(currentTournamentId, tournamentStartTime, tournamentEndTime);
    }

    function overrideActiveWindowForDemo(uint256 _durationSeconds) external onlyOracle {
        require(!isDistributed[currentTournamentId], "Ronde sudah selesai");
        tournamentStartTime = block.timestamp;
        tournamentEndTime = block.timestamp + _durationSeconds;
        emit RoundScheduled(currentTournamentId, tournamentStartTime, tournamentEndTime);
    }

    function getLeaderboard(uint256 _tournamentId) external view returns (PlayerScore[] memory) {
        return tournamentLeaderboards[_tournamentId];
    }

    function _update(address to, uint256 tokenId, address auth) internal override returns (address) {
        address from = _ownerOf(tokenId);
        require(from == address(0) || to == address(0), "Soulbound NFT tidak dapat dipindahtangankan");
        return super._update(to, tokenId, auth);
    }
}