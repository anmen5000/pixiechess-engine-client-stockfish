const express = require('express');
const cors = require('cors');
const { spawn } = require('child_process');

const app = express();
app.use(cors());
app.use(express.json());

// 🔥 CẤU HÌNH PHẦN CỨNG (boss.bat: node server_boss.js %CORES% %RAM%)
const thread =  process.argv[2] || 8;
const ram = process.argv[3] || 8;
const PORT = 4399;
const STOCKFISH_PATH = './fairy-stockfish.exe';

// 🛑 CẤU HÌNH POOL & QUEUE
const BOT_ELOS = [3333];
const MAX_ENGINES = BOT_ELOS.length;
const enginePool = [];
const requestQueue = [];

// =======================================================
// 🎛️ CÔNG TẮC TÍNH NĂNG
// =======================================================
// true : mỗi accountKey được gán cố định 1 engine (2 tab = MAX_ENGINES >= 2)
// false: con nào rảnh thì bốc con đó
const ENGINE_PER_ACCOUNT = true;

// true : sau khi trả nước, engine nghĩ trước nước dự đoán của địch
const ENABLE_PONDER = false;

const ENABLE_NNUE = false
// Chỉ nhận ponder hit khi request MultiPV <= giá trị này (ponder luôn chạy MultiPV 1)
const PONDER_MULTIPV = 1;

// Chốt CPU khi ván treo / địch nghĩ quá lâu
const PONDER_MAX_MS = 33333;

// Hit: nghĩ thêm remain + (tỉ lệ × movetime). 0 = chỉ remain (cũ).
const PONDER_HIT_EXTRA_RATIO = 0.4;
// Dưới ngưỡng này (gấp giờ, client ~1.5–3s) không cộng extra — tránh hết giờ.
const PONDER_HIT_EXTRA_MIN_MOVETIME = 4000;
// Chỉ mua extra khi remain đã bị ponder ăn gần hết (< 50% movetime).
// Remain còn 8s/10s thì không +8s nữa (lãng phí đồng hồ).
const PONDER_HIT_EXTRA_REMAIN_BELOW = 0.5;

// =======================================================
// 🔍 REGEX ĐỌC OUTPUT UCI
// =======================================================
// Một ô: ô trên bàn (e4) hoặc ô ngoài bàn [x,y]
const SQ_SRC = '(?:\\[-?\\d+,-?\\d+\\]|[a-h][1-8])';
// Nước đi UCI: thả quân (B@d2) | 2–3 ô (e2e4, g1[8,1], d1d1e5) + chữ phong cấp (e7e8q)
const MOVE_SRC = `(?:\\+?[A-Za-z]@${SQ_SRC}|${SQ_SRC}{2,3}[a-z+-]?)`;
const BESTMOVE_RE = new RegExp(`bestmove\\s+(${MOVE_SRC}|\\(none\\))(?:\\s+ponder\\s+(${MOVE_SRC}))?`, 'i');
const MOVE_ONLY_RE = new RegExp(`^${MOVE_SRC}$`, 'i');
const PV_TOKEN_RE = new RegExp(MOVE_SRC, 'gi');

// Chữ ký vị trí: request mới khớp ponder khi CÙNG fen + CÙNG chuỗi moves
function ponderKeyOf(fen, moves) {
    return `${String(fen || '').trim()}|${(moves || []).join(' ')}`;
}

function shortKey(key) {
    const s = String(key || '');
    return s.length > 10 ? `${s.slice(0, 6)}…${s.slice(-4)}` : s;
}

const accountBindings = new Map();

let rawHash = Math.floor(((ram / MAX_ENGINES) * 1024) * 0.5);
let hashSize = Math.pow(2, Math.floor(Math.log2(rawHash))); 
if (hashSize > 1024) hashSize = 1024;

let finalThreads = (parseInt(thread) > 20) ? Math.floor((thread / MAX_ENGINES) * 1.5) : Math.floor((thread / MAX_ENGINES) * 1.2)
if (finalThreads < 1) finalThreads = 1;
console.log(`\n==================================================`);
console.log(`🚀 INITIALIZING ENGINE POOLING SYSTEM (DATA CENTER)`);
console.log(`🤖 Active Bots: ${MAX_ENGINES} running 24/7 in background`);
console.log(`⚙️ Resources/Bot: ${finalThreads} Threads | ${hashSize} MB RAM`);
console.log(`🔗 Dedicated engine per account: ${ENGINE_PER_ACCOUNT ? 'ON' : 'OFF (any idle bot available)'}`);
console.log(`🔮 Ponder (think on opponent's time): ${ENABLE_PONDER ? `ON (max ${PONDER_MAX_MS}ms, hit +${Math.round(PONDER_HIT_EXTRA_RATIO * 100)}% movetime if >=${PONDER_HIT_EXTRA_MIN_MOVETIME}ms)` : 'OFF'}`);
console.log(`==================================================\n`);

class EngineWorker {
    constructor(id, elo) {
        this.id = id;
        this.elo = elo;
        this.isBusy = false;
        this.ready = false;
        this.resolveFunc = null;
        this.possibleMoves = [];
        this.stopTimer = null;
        this.killTimer = null;
        this.currentReqData = null;
        this.kmSearchCount = 0;
        this.recycling = false;
        this.isPondering = false;
        this.ponderCtx = null;
        this.discardBestmove = false;
        this.pendingAfterPonder = null;
        this.ponderCapTimer = null;
        this.ponderAbortTimer = null;
        this.ponderStopTimer = null;
        this.claimed = false;
        this.bestPv = null;
        this.bootEngine();
    }

    bootEngine() {
        this.ready = false;
        this.process = spawn(STOCKFISH_PATH);

        this.process.stderr.on('data', (data) => {
            const msg = data.toString().trim();
            if (msg) console.error(`⚠️ [Bot ${this.id} stderr] ${msg}`);
        });
        this.process.stdin.on('error', (err) => {
            console.error(`⚠️ [Bot ${this.id}] stdin: ${err.message}`);
        });
        this.process.on('error', (err) => {
            console.error(`⚠️ [Bot ${this.id}] spawn: ${err.message}`);
        });

        this.process.stdout.on('data', (data) => {
            const output = data.toString();
            if (output.includes('readyok')) {
                this.ready = true;
                console.log(`🟢 [Bot ${this.id}] Engine ready (readyok)`);
                processQueue();
            }
            if (!this.isBusy && !this.isPondering) return;
            const lines = output.split('\n');

            for (let line of lines) {
                const mpvMatch = line.match(/\bmultipv\s+(\d+)/i);
                const scoreMatch = line.match(/\bscore\s+(cp|mate)\s+(-?\d+)/i);
                const pvMatch = line.match(/\bpv\s+(.+?)\s*$/i);
                if (mpvMatch && scoreMatch && pvMatch) {
                    const mpvIdx = parseInt(mpvMatch[1], 10);
                    const type = scoreMatch[1];
                    const scoreVal = parseInt(scoreMatch[2]);
                    const chain = pvMatch[1].match(PV_TOKEN_RE) || [];

                    if (chain.length > 0) {
                        const move = chain[0];
                        let normalizedScore = 0;
                        if (type === 'mate') {
                            normalizedScore = scoreVal > 0 ? 10000 - scoreVal : -10000 - scoreVal;
                        } else {
                            normalizedScore = scoreVal / 10;
                        }

                        const existing = this.possibleMoves.find(m => m.uci === move);
                        if (existing) existing.score = normalizedScore;
                        else this.possibleMoves.push({ uci: move, score: normalizedScore });

                        const isBound = /\b(lowerbound|upperbound)\b/i.test(line);
                        if (mpvIdx === 1 && !isBound && chain.length > 1) {
                            const depthMatch = line.match(/\bdepth\s+(\d+)/i);
                            const depth = depthMatch ? parseInt(depthMatch[1], 10) : 0;
                            if (!this.bestPv || depth >= this.bestPv.depth) {
                                this.bestPv = { depth, chain };
                            }
                        }
                    }
                }

                if (line.includes('bestmove')) {
                    let bestMove = null;
                    let ponderMove = null;
                    const bestMatch = line.match(BESTMOVE_RE);
                    if (bestMatch) {
                        if (bestMatch[1] && bestMatch[1] !== "(none)") bestMove = bestMatch[1];
                        if (bestMatch[2]) ponderMove = bestMatch[2];
                    }

                    if (this.discardBestmove) {
                        this.clearPonderState();
                        const cb = this.pendingAfterPonder;
                        this.pendingAfterPonder = null;
                        if (cb) cb();
                        else processQueue();
                        continue;
                    }

                    // 🛡️ CHẶN RACE CONDITION TẠI ĐÂY
                    if (this.isPondering && !this.isBusy) {
                        // Engine nhả bestmove sớm trong lúc đang Ponder (do tìm ra Mate hoặc hết 60s)
                        if (this.ponderCtx) {
                            this.ponderCtx.engineFinishedEarly = true;
                            // Lưu tạm kết quả lại, chờ Ponder Hit gọi ra
                            this._cachedEarlyMoves = this.possibleMoves.slice();
                            this._cachedEarlyPonder = ponderMove;
                            this._cachedEarlyBest = bestMove;
                            console.log(`⚡ [Bot ${this.id}] Ponder finished EARLY! Holding result, waiting for opponent's move...`);
                        } else {
                            this.clearPonderState();
                            processQueue();
                        }
                        continue;
                    }
                    
                    if (!ponderMove && this.bestPv && this.bestPv.chain[0] === bestMove && this.bestPv.chain[1]) {
                        ponderMove = this.bestPv.chain[1];
                    }

                    let orderedMoves = [];
                    if (bestMove) {
                        let bestObj = this.possibleMoves.find(m => m.uci === bestMove);
                        if (bestObj) orderedMoves.push(bestObj);
                        else orderedMoves.push({ uci: bestMove, score: 0 });
                    }
                    if ((this.currentMultiPV || 1) > 1) {
                        this.possibleMoves
                            .sort((a, b) => b.score - a.score)
                            .forEach(m => {
                                if (!orderedMoves.some(o => o.uci === m.uci)) orderedMoves.push(m);
                            });
                    }

                    this.finish(orderedMoves, ponderMove, bestMove);
                }
            }
        });

        this.process.on('exit', (code) => {
            const wasRecycle = this.recycling;
            this.recycling = false;
            this.ready = false;
            if (wasRecycle) {
                console.log(`♻️ [Bot ${this.id}] Recycle complete, booting fresh engine...`);
                setTimeout(() => this.bootEngine(), 200);
                return;
            }
            console.error(`💀 [Bot ${this.id}] CRASHED (code=${code})! Respawning new instance...`);
            this.ready = false;
            const crashedReq = this.currentReqData;
            const salvage = this.possibleMoves.slice();

            const afterPonder = this.pendingAfterPonder;
            this.pendingAfterPonder = null;
            this.clearPonderState();
            this.claimed = false;
            if (afterPonder) afterPonder();

            if (this.isBusy && crashedReq) {
                if (salvage.length > 0) {
                    salvage.sort((a, b) => b.score - a.score);
                    console.error(`   → Salvaged ${salvage.length} move(s) from PV before crash. FEN: ${crashedReq.fen}`);
                    this.finish(salvage);
                } else {
                    crashedReq.crashRetries = (crashedReq.crashRetries || 0) + 1;
                    console.error(`   Crashed FEN (no salvageable moves): ${crashedReq.fen}`);
                    this.isBusy = false;
                    this.resolveFunc = null;
                    this.currentReqData = null;
                    this.possibleMoves = [];
                    if (this.killTimer) clearTimeout(this.killTimer);
                    if (this.stopTimer) clearTimeout(this.stopTimer);
                    if (crashedReq.crashRetries <= 2) {
                        requestQueue.unshift(crashedReq);
                        console.log(`   → Re-queued FEN (attempt ${crashedReq.crashRetries}/2), waiting for engine reboot.`);
                    } else if (!crashedReq.res.headersSent && !crashedReq.res.writableEnded) {
                        crashedReq.res.json({ moves: [] });
                        console.error(`   → Dropped FEN after 2 crashes.`);
                    }
                }
            }

            setTimeout(() => this.bootEngine(), 300);
        });

        this.send("uci");
        this.send("setoption name VariantPath value variants.ini");
        this.send("setoption name UCI_Variant value pixiechess");
        if (ENABLE_NNUE) {
            console.log(`NNUE enabled`);
            this.send("setoption name Use NNUE value true");
            this.send("setoption name EvalFile value pixiechess.nnue");
        } else {
            this.send("setoption name Use NNUE value false");
        }   
        this.send("setoption name Ponder value true");
        this.send(`setoption name Hash value ${hashSize}`);
        this.send(`setoption name Threads value ${finalThreads}`);

        if (parseInt(this.elo) < 2999) {
            console.log(`[Bot ${this.id}] ELO capped at: ${this.elo}`);
            this.send(`setoption name UCI_Elo value ${this.elo}`);
            this.send("setoption name UCI_LimitStrength value true");
        } else {
            console.log(`[Bot ${this.id}] Max strength (no ELO limit)`);
        }
        this.send("isready");
    }

    send(cmd) {
        try {
            if (this.process && this.process.stdin && this.process.stdin.writable) {
                this.process.stdin.write(cmd + "\n");
            }
        } catch (err) {
            console.error(`⚠️ [Bot ${this.id}] send fail: ${err.message}`);
        }
    }

    clearPonderState() {
        if (this.ponderCapTimer) { clearTimeout(this.ponderCapTimer); this.ponderCapTimer = null; }
        if (this.ponderAbortTimer) { clearTimeout(this.ponderAbortTimer); this.ponderAbortTimer = null; }
        if (this.ponderStopTimer) { clearTimeout(this.ponderStopTimer); this.ponderStopTimer = null; }
        this.isPondering = false;
        this.ponderCtx = null;
        this.discardBestmove = false;
        this.possibleMoves = [];
        this.bestPv = null;
    }

    finish(moves, ponderMove, bestMove) {
        if (this.stopTimer) clearTimeout(this.stopTimer);
        if (this.killTimer) clearTimeout(this.killTimer);
        if (this.ponderStopTimer) { clearTimeout(this.ponderStopTimer); this.ponderStopTimer = null; }

        const doneReq = this.currentReqData;
        const pvChain = (this.bestPv && bestMove && this.bestPv.chain[0] === bestMove)
            ? this.bestPv.chain.slice()
            : null;

        if (this.resolveFunc) {
            this.resolveFunc(moves, ponderMove || null, pvChain);
            this.resolveFunc = null;
        }
        this.isBusy = false;
        this.claimed = false;
        this.currentReqData = null;
        this.possibleMoves = [];
        this.bestPv = null;
        this.req = null;
        this.kmSearchCount = (this.kmSearchCount || 0) + (this.lastFenHadKm ? 1 : 0);
        const recycleAfterKm = 3;
        if (this.lastFenHadKm && this.kmSearchCount >= recycleAfterKm && this.process) {
            this.kmSearchCount = 0;
            this.ready = false;
            this.recycling = true;
            console.log(`♻️ [Bot ${this.id}] Recycling engine process after ${recycleAfterKm} off-board Knightmare searches.`);
            try { this.process.kill(); } catch (e) {}
            return;
        }
        console.log(`[-] Bot ${this.id} finished calculating. Idle and waiting for next command.`);

        processQueue();

        const bestUci = moves && moves[0] && (moves[0].uci || moves[0]);
        if (!this.isBusy && !this.claimed) {
            this.startPonder(doneReq, bestUci, ponderMove);
        }
    }

    // === THAY THẾ TOÀN BỘ CÁC HÀM PONDER BẰNG ĐOẠN NÀY ===

    startPonder(doneReq, myMove, ponderMove) {
        if (!ENABLE_PONDER || !this.ready || this.isBusy || this.isPondering || this.recycling) return;
        if (!doneReq || doneReq.clientGone || doneReq.skipPonder) return;
        if (!myMove || !ponderMove || !MOVE_ONLY_RE.test(myMove) || !MOVE_ONLY_RE.test(ponderMove)) return;

        // Tối ưu RAM: Không dùng concat, đẩy trực tiếp vào mảng (Mutation) để tái sử dụng
        const moves = Array.isArray(doneReq.moves) ? doneReq.moves.slice() : [];
        moves.push(myMove, ponderMove);

        this.isPondering = true;
        this.possibleMoves = [];
        this.bestPv = null;
        
        // Tối ưu chuỗi: Lưu luôn chuỗi moves để so sánh O(1) lúc Hit
        const movesStr = moves.join(' ');
        this.ponderCtx = {
            fen: doneReq.fen,
            movesStr: movesStr, 
            myMove: myMove,
            ponderMove: ponderMove,
            accountKey: doneReq.accountKey || null,
            startedAt: performance.now(),
            engineFinishedEarly: false // 🛡️ Cờ chống Race Condition
        };

        // Tối ưu I/O: Chỉ gửi MultiPV nếu nó thực sự khác biệt
        if (this.currentMultiPV !== PONDER_MULTIPV) {
            this.send(`setoption name MultiPV value ${PONDER_MULTIPV}`);
            this.currentMultiPV = PONDER_MULTIPV;
        }

        this.send(`position fen ${doneReq.fen} moves ${movesStr}`);
        this.send(`go ponder infinite`);
        console.log(`🔮 [Bot ${this.id}] Ponder: played ${myMove}, predicting ${ponderMove} — thinking ahead...`);

        this.ponderCapTimer = setTimeout(() => {
            if (this.isPondering && !this.isBusy) {
                console.log(`⏹️ [Bot ${this.id}] Ponder exceeded ${PONDER_MAX_MS}ms — stopping to save CPU.`);
                this.discardBestmove = true;
                this.pendingAfterPonder = null;
                this.send('stop');
            }
        }, PONDER_MAX_MS);
    }

    ponderHit(reqData) {
        const elapsed = performance.now() - this.ponderCtx.startedAt;
        if (this.ponderCapTimer) { clearTimeout(this.ponderCapTimer); this.ponderCapTimer = null; }

        this.isPondering = false;
        this.discardBestmove = false;
        this.claimed = false;
        this.isBusy = true;
        this.currentReqData = reqData;
        this.lastFenHadKm = /\[km:/i.test(String(reqData.fen || ''));
        this.resolveFunc = makeResolver(this, reqData, true);

        // 🛡️ CHỐNG RACE CONDITION: Nếu Engine đã nhả bestmove (vì tìm thấy Mate) từ lúc đang Ponder
        if (this.ponderCtx.engineFinishedEarly) {
            console.log(`⚡ [Bot ${this.id}] PONDER HIT! Engine already finished early — returning cached result immediately!`);
            this.ponderCtx = null;
            // Kích hoạt hàm finish ngay lập tức với dữ liệu đã lưu
            this.finish(this._cachedEarlyMoves, this._cachedEarlyPonder, this._cachedEarlyBest);
            return;
        }

        this.ponderCtx = null;

        const want = Math.max(1000, reqData.movetime || 3000);
        const remain = Math.max(100, Math.round(want - elapsed));
        const timeTrouble = want < PONDER_HIT_EXTRA_MIN_MOVETIME;
        const remainAlreadyOk = remain >= want * PONDER_HIT_EXTRA_REMAIN_BELOW;
        const extra = (timeTrouble || remainAlreadyOk) ? 0 : Math.max(0, Math.round(want * PONDER_HIT_EXTRA_RATIO));
        
        const wait = Math.min(remain + extra, want + 4000);
        const skipWhy = timeTrouble ? 'time trouble' : (remainAlreadyOk ? 'enough remaining' : `${Math.round(PONDER_HIT_EXTRA_RATIO * 100)}%`);
        console.log(`🎯 [Bot ${this.id}] PONDER HIT! Thought ahead ${Math.round(elapsed)}ms — remain ${remain}ms + extra ${extra}ms (${skipWhy}) → stopping in ${wait}ms`);

        // Gửi lệnh hit cho C++
        this.send('ponderhit');

        // Bọc thép hàm setTimeout, kiểm tra kỹ isBusy để tránh gửi stop bậy bạ
        this.ponderStopTimer = setTimeout(() => {
            if (this.isBusy) this.send('stop');
        }, wait);

        this.killTimer = setTimeout(() => {
            if (this.isBusy) {
                console.log(`⚠️ [Bot ${this.id}] Ponder hit timed out without bestmove — sending 2nd 'stop'...`);
                this.send('stop');
                this.stopTimer = setTimeout(() => {
                    if (this.isBusy) {
                        console.log(`⚠️ [Bot ${this.id}] Still no bestmove returned. Salvaging PV.`);
                        this.finish(this.possibleMoves.length ? this.possibleMoves : [], null, null);
                    }
                }, 2000);
            }
        }, wait + 4000);
    }

    abortPonder(cb) {
        if (!this.isPondering) return cb();
        if (this.ponderCapTimer) { clearTimeout(this.ponderCapTimer); this.ponderCapTimer = null; }

        const missed = this.ponderCtx ? this.ponderCtx.ponderMove : '?';
        console.log(`🙅 [Bot ${this.id}] Ponder MISS (opponent didn't play ${missed}) — aborting, starting normal search.`);

        this.discardBestmove = true;
        this.pendingAfterPonder = cb;
        this.send('stop');

        this.ponderAbortTimer = setTimeout(() => {
            if (this.pendingAfterPonder === cb) {
                console.log(`⚠️ [Bot ${this.id}] Ponder did not return bestmove after 'stop' — ignoring and continuing.`);
                this.pendingAfterPonder = null;
                this.clearPonderState();
                cb();
            }
        }, 2000);
    }
    
    assign(reqData) {
        this.claimed = true;
        if (this.isPondering && this.ponderCtx) {
            // Tối ưu O(1) so sánh chuỗi
            const reqMovesStr = (reqData.moves || []).join(' ');
            const canHit = (reqData.fen === this.ponderCtx.fen) 
                && (reqMovesStr === this.ponderCtx.movesStr)
                && ((reqData.multiPV || 1) <= PONDER_MULTIPV)
                && !reqData.newGame;

            if (canHit) {
                console.log(`🎯 [Bot ${this.id}] Ponder hit request fen=${String(reqData.fen).slice(0, 48)}...`);
                return this.ponderHit(reqData);
            }
            return this.abortPonder(() => this.calculate(reqData));
        }
        this.calculate(reqData);
    }

    calculate(reqData) {
        this.claimed = false;
        if (!this.ready) {
            requestQueue.unshift(reqData);
            return;
        }
        this.isBusy = true;
        this.currentReqData = reqData;
        this.possibleMoves = [];
        this.bestPv = null;
        this.currentMultiPV = reqData.multiPV || 1;
        this.resolveFunc = makeResolver(this, reqData, false);
        const pv = Math.max(1, reqData.multiPV || 1);
        this.send(`setoption name MultiPV value ${pv}`);
        if (reqData.newGame)
            this.send("ucinewgame");
        let posCmd = `position fen ${reqData.fen}`;
        if (reqData.moves && reqData.moves.length > 0)
            posCmd += ` moves ${reqData.moves.join(' ')}`;

        console.log(`LONGWANG: sent ${posCmd}`);
        this.send(posCmd);
        const kmOffboard = /\[km:/i.test(String(reqData.fen || ''));
        this.lastFenHadKm = kmOffboard;
        const mt = Math.max(500, reqData.movetime || 3000);
        this.send(`go movetime ${mt}`);

        this.killTimer = setTimeout(() => {
            console.log(`⚠️ [Bot ${this.id}] Exceeded ${mt}ms + 2s without bestmove — sending 'stop' (engine stalled?)...`);
            this.send("stop");
            this.stopTimer = setTimeout(() => {
                console.log(`⚠️ [Bot ${this.id}] No bestmove after 'stop'. Salvaging PV.`);
                this.finish(this.possibleMoves.length ? this.possibleMoves : [], null, null);
            }, 2000);
        }, mt + 2000);
    }
}

function makeResolver(worker, reqData, viaPonder) {
    return (moves, ponderMove, pvChain) => {
        const timeTotal = (performance.now() - reqData.timeReceived).toFixed(0);
        const first = moves && moves[0];
        const firstUci = first && (first.uci || first);
        const tag = viaPonder ? ' 🎯[PONDER HIT]' : '';
        console.log(`✅ [Bot ${worker.id}] BEST MOVE: ${firstUci || 'none'}${tag} (Total time: ${timeTotal}ms)\n`);

        let nextBest = null;
        if (pvChain && pvChain.length > 2 && ponderMove && pvChain[1] === ponderMove) {
            nextBest = pvChain[2];
        }

        if (reqData.res && !reqData.res.headersSent && !reqData.res.writableEnded && !reqData.res.destroyed) {
            reqData.res.json({
                moves,
                ponder: ponderMove || null,
                pv: pvChain || null,
                nextBest,
                ponderHit: !!viaPonder
            });
        } else if (reqData.clientGone) {
            console.log(`⚠️ [Bot ${worker.id}] Client disconnected — skipping JSON response (${moves?.length || 0} move(s)).`);
        }
    };
}

function hashFen(str) {
    let hash = 1779033703;
    for (let i = 0; i < str.length; i++) {
        const char = str.charCodeAt(i);
        hash = Math.imul(hash ^ char, 3432918353);
        hash = (hash << 13) | (hash >>> 19);
    }
    return (hash ^ (hash >>> 16)) >>> 0;
}

function getSeededFloatFromFen(fen, min = 0.7, max = 1.3, decimals = 8) {
    const seed = hashFen(fen);
    const a = 1664525;
    const c = 1013904223;
    const m = Math.pow(2, 32);
    const pseudoRandomInt = (a * seed + c) % m;
    const pseudoRandomFloat = pseudoRandomInt / m;
    const result = min + pseudoRandomFloat * (max - min);
    const power = Math.pow(10, decimals);
    return Math.round(result * power) / power;
}

for (let i = 0; i < MAX_ENGINES; i++) {
    enginePool.push(new EngineWorker(i + 1, BOT_ELOS[i]));
}

function workerIsFree(e) {
    return e.ready && !e.isBusy && !e.claimed && !e.recycling;
}

function findWorkerFor(reqData) {
    const free = enginePool.filter(workerIsFree);
    if (free.length === 0) return null;

    if (!ENGINE_PER_ACCOUNT || !reqData.accountKey) {
        return free.find(e => !e.isPondering) || free[0];
    }

    const boundId = accountBindings.get(reqData.accountKey);
    if (boundId != null) {
        const bound = enginePool.find(e => e.id === boundId);
        if (bound) return workerIsFree(bound) ? bound : null;
        accountBindings.delete(reqData.accountKey);
    }

    const load = new Map();
    for (const id of accountBindings.values()) load.set(id, (load.get(id) || 0) + 1);
    let pick = null;
    for (const e of free) {
        if (!pick || (load.get(e.id) || 0) < (load.get(pick.id) || 0)) pick = e;
    }
    if (pick) {
        accountBindings.set(reqData.accountKey, pick.id);
        console.log(`🔗 [Queue] Bound wallet ${shortKey(reqData.accountKey)} -> Bot ${pick.id}`);
    }
    return pick;
}

function processQueue() {
    for (let i = 0; i < requestQueue.length; i++) {
        const reqData = requestQueue[i];
        const worker = findWorkerFor(reqData);
        if (!worker) continue;

        requestQueue.splice(i, 1);
        const timeWaiting = (performance.now() - reqData.timeReceived).toFixed(0);
        const acctTag = (ENGINE_PER_ACCOUNT && reqData.accountKey) ? ` [acc ${shortKey(reqData.accountKey)}]` : '';
        console.log(`▶️ [Queue] Dispatched FEN to Bot ${worker.id}${acctTag} (Queue wait: ${timeWaiting}ms)`);
        worker.req = reqData.req;
        worker.assign(reqData);
        return processQueue();
    }
}

app.post('/get-moves', (req, res) => {
    const timeReceived = performance.now();
    let { fen, multiPV, depth, movetime, moves, newGame, accountKey, userId, gameId, skipPonder } = req.body;

    // Chỉ địa chỉ ví 0x (ghostUserId). Không dùng gameId — cùng acc sang ván mới vẫn Bot cũ.
    const rawKey = String(accountKey || userId || '').toLowerCase();
    const acctKey = /^0x[a-f0-9]{40}$/.test(rawKey) ? rawKey : null;

    const onClientCancel = () => {
        const qIdx = requestQueue.findIndex(item => item.req === req);
        if (qIdx !== -1) {
            console.log(`🚫 [Queue] Client cancelled — removed from queue`);
            requestQueue.splice(qIdx, 1);
            return;
        }
        const busyBot = enginePool.find(e => e.isBusy && e.req === req);
        if (busyBot && busyBot.currentReqData && !busyBot.currentReqData.clientGone) {
            busyBot.currentReqData.clientGone = true;
            console.log(`🚫 [Queue] Client cancelled (Ctrl+Z / Stop) — stopping Bot ${busyBot.id}`);
            busyBot.send("stop");
        }
    };
    req.on('aborted', onClientCancel);
    res.on('close', () => { if (!res.writableEnded) onClientCancel(); });

    movetime = Math.max(500, Math.floor(Number(movetime) || 3000));
    requestQueue.push({
        req, res, fen,
        moves: moves || [],
        newGame: !!newGame,
        multiPV, depth, movetime, timeReceived,
        accountKey: acctKey,
        skipPonder: !!skipPonder
    });
    processQueue();
});

app.post('/log', (req, res) => {
    if (req.body && req.body.msg) {
        console.log(req.body.msg);
    }
    res.sendStatus(200);
});

// =======================================================
// ⏳ API CỖ MÁY THỜI GIAN: TRÍCH XUẤT FEN TỪ LỊCH SỬ NƯỚC ĐI
// =======================================================
app.post('/get-history-fens', async (req, res) => {
    const { startFen, moves } = req.body;
    if (!startFen || !Array.isArray(moves)) {
        return res.status(400).json({ error: "Missing startFen or moves" });
    }

    console.log(`⏳ [TimeMachine] Reconstructing history for ${moves.length} move(s)...`);
    
    const engine = spawn(STOCKFISH_PATH);
    let currentResolve = null;
    let fens = [];
    
    // Hàm gửi lệnh và chờ kết quả
    const sendCommand = (cmd, waitForTerm) => {
        return new Promise((resolve) => {
            currentResolve = { term: waitForTerm, resolve };
            engine.stdin.write(cmd + "\n");
        });
    };

    let currentFen = "";
    engine.stdout.on('data', (data) => {
        const output = data.toString();
        const lines = output.split('\n');
        
        for (let line of lines) {
            if (line.startsWith('Fen: ')) {
                currentFen = line.replace('Fen: ', '').trim();
            }
            if (currentResolve && line.includes(currentResolve.term)) {
                currentResolve.resolve(currentFen);
                currentResolve = null;
            }
        }
    });

    // 1. Khởi động Engine và nạp luật PixieChess
    await sendCommand("uci", "uciok");
    engine.stdin.write("setoption name VariantPath value variants.ini\n");
    engine.stdin.write("setoption name UCI_Variant value pixiechess\n");
    engine.stdin.write("setoption name Use NNUE value false\n");
    await sendCommand("isready", "readyok");

    // 2. Chụp FEN mở cờ (Lượt 0)
    engine.stdin.write(`position fen ${startFen}\n`);
    let fen0 = await sendCommand("d", "Checkers:");
    fens.push({ turn: 0, fen: fen0, move: "Start" });

    // 3. Tua lần lượt từng nước đi và chụp FEN
    let moveChain = "";
    for (let i = 0; i < moves.length; i++) {
        moveChain += (moveChain ? " " : "") + moves[i];
        engine.stdin.write(`position fen ${startFen} moves ${moveChain}\n`);
        let fen = await sendCommand("d", "Checkers:");
        fens.push({ turn: i + 1, fen: fen, move: moves[i] });
    }

    // 4. Dọn dẹp và trả kết quả
    engine.kill();
    console.log(`✅ [TimeMachine] Reconstructed ${fens.length} FEN(s)!`);
    res.json({ fens });
});

// =======================================================
// 🛡️ VALIDATOR + ĐỒNG BỘ FEN THỰC TẾ (d + go perft 1 ~ 4ms, KHÔNG ẢNH HƯỞNG PONDER)
// =======================================================
let valProc = null, valReady = false, valBusy = false, valCur = null;
const valQueue = [];

function bootValidator() {
    valReady = false;
    valProc = spawn(STOCKFISH_PATH);
    let buf = '';
    valProc.stdout.on('data', (chunk) => {
        buf += chunk.toString();
        const lines = buf.split('\n');
        buf = lines.pop();
        for (const raw of lines) {
            const line = raw.trim();
            if (line.includes('readyok')) {
                valReady = true;
                runNextVal();
            } else if (valCur) {
                if (line.startsWith('Fen: ')) {
                    valCur.fen = line.slice(5).trim();
                } else if (/^[^\s:]+:\s+1$/.test(line) && !/^(Fen|Sfen|Key|Checkers|Chased|Winner):/i.test(line)) {
                    valCur.legal.push(line.split(':')[0].trim());
                } else if (line.startsWith('Nodes searched:')) {
                    const done = valCur;
                    valCur = null; valBusy = false;
                    clearTimeout(done.timer);
                    done.resolve({ fen: done.fen, moves: done.legal });
                    runNextVal();
                }
            }
        }
    });
    valProc.on('exit', () => {
        valReady = false; valBusy = false;
        if (valCur) { clearTimeout(valCur.timer); valCur.resolve(null); valCur = null; }
        setTimeout(bootValidator, 400);
    });
    valProc.stdin.on('error', () => {});
    valProc.stdin.write(
        'uci\nsetoption name VariantPath value variants.ini\nsetoption name UCI_Variant value pixiechess\n' +
        'setoption name Use NNUE value false\nsetoption name Hash value 16\nsetoption name Threads value 1\nisready\n'
    );
}
bootValidator();

function runNextVal() {
    if (!valReady || valBusy || !valQueue.length) return;
    valBusy = true;
    const job = valQueue.shift();
    valCur = job;
    job.timer = setTimeout(() => {
        if (valCur === job) {
            valCur = null; valBusy = false;
            job.resolve(null);
            try { valProc.kill(); } catch (e) {}
        }
    }, 3000);
    let cmd = `position fen ${job.startFen}`;
    if (job.history.length) cmd += ` moves ${job.history.join(' ')}`;
    valProc.stdin.write(`${cmd}\nd\ngo perft 1\n`);
}

app.post('/legal-moves', async (req, res) => {
    const { fen, moves } = req.body || {};
    if (!fen) return res.status(400).json({ error: 'Missing fen' });
    const data = await new Promise((resolve) => {
        valQueue.push({ startFen: fen, history: Array.isArray(moves) ? moves : [], fen: null, legal: [], resolve });
        runNextVal();
    });
    if (!data) return res.status(503).json({ error: 'Validator busy/restarting' });
    res.json(data); // Trả về { fen: "FEN thực tế sau toàn bộ chuỗi moves", moves: [...] }
});

app.listen(PORT, () => {
    console.log(`🚀 API Server listening at http://localhost:${PORT}`);
});