// Global State
let currentPage = 'dashboard';
let db = null;
let trades = [];
let sessions = [];
let totalBalance = 1000; // Starting balance, you can adjust this
let currentSession = null;
let streak = { dailyWinStreak: 0, currentSessionWinStreak: 0 };
const WIN_LOSS_THRESHOLD = 3;
const SESSIONS_PER_DAY = 2;
const MONTHLY_SESSION_GOAL = 60;
let dailyUnlocked = false;

// Data models for the IndexedDB schema
const DB_NAME = 'trading_journal';
const DB_VERSION = 2;
const DataModels = {
    trades: { keyPath: 'id', autoIncrement: true },
    sessions: { keyPath: 'id', autoIncrement: true },
    streaks: { keyPath: 'date', autoIncrement: false },
    dailyStatus: { keyPath: 'date', autoIncrement: false }
};
const strategyData = {
    coreConcept: "Trade based on trendline breakouts using zigzag swing points, key candle momentum, and optional stochastic confirmation. Avoid noisy markets (chaotic candles) and congested markets (tight-range trapped zones).",
    hierarchy: [
        { name: 'Zigzag', description: 'Identify swing highs/lows for trend direction. Basis for trendline drawing, horizontal support/resistance, and breakout detection.' },
        { name: 'Trendline', description: 'Drawn between last two zigzag points. Trade is considered only when price interacts or breaks trendline.' },
        { name: 'Key Candle', description: 'First candle crossing trendline triggers trade.' },
        { name: 'Momentum Check', description: 'Count previous N candles’ direction, size, and sequence to measure market pressure.' },
        { name: 'Stochastic', description: 'Overbought (>80) → bearish confirmation. Oversold (<20) → bullish confirmation.' },
    ],
    noiseFilters: [
        { name: 'Average Wick Ratio', formula: '\\text{Wick Ratio} = \\frac{Upper Wick + Lower Wick}{High - Low}' },
        { name: 'Consecutive Small-Body Candles', formula: 'If last N candles’ body < k \\times average candle \\rightarrow skip.' },
        { name: 'Low Volatility', formula: '\\text{Range} = \\text{Highest High} - \\text{Lowest Low}' },
    ],
    congestionFilters: [
        { name: 'Zigzag Clustering', description: 'Standard deviation of zigzag highs/lows low → congested.' },
        { name: 'Repeated Trendline Tests', description: 'Count failed breakout attempts. If trendline is broken but price returns multiple times → treat as congested.' },
        { name: 'Tight Price Range', formula: '\\text{Range Ratio} = \\frac{\\text{Highest High} - \\text{Lowest Low}}{\\text{Average Candle Size}}' },
    ],
    weeklyBreakdown: [
        { week: 1, perTrade: '$2', perSession: '$6', perDay: '$12', perWeek: '$84' },
        { week: 2, perTrade: '$6', perSession: '$18', perDay: '$36', perWeek: '$252' },
        { week: 3, perTrade: '$10', perSession: '$30', perDay: '$60', perWeek: '$420' },
        { week: 4, perTrade: '$15', perSession: '$45', perDay: '$90', perWeek: '$630' },
    ],
    monthTotal: '$1,386',
};

// Dark Mode Logic
const sunIcon = document.getElementById('sun-icon');
const moonIcon = document.getElementById('moon-icon');

function applyTheme(theme) {
    const html = document.documentElement;
    if (theme === 'dark') {
        html.classList.add('dark');
        if(sunIcon) sunIcon.classList.add('hidden');
        if(moonIcon) moonIcon.classList.remove('hidden');
    } else {
        html.classList.remove('dark');
        if(sunIcon) sunIcon.classList.remove('hidden');
        if(moonIcon) moonIcon.classList.add('hidden');
    }
}

function toggleDarkMode() {
    const html = document.documentElement;
    if (html.classList.contains('dark')) {
        localStorage.setItem('theme', 'light');
        applyTheme('light');
    } else {
        localStorage.setItem('theme', 'dark');
        applyTheme('dark');
    }
}

const preferredTheme = localStorage.getItem('theme') || (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
applyTheme(preferredTheme);

/**
 * Initializes IndexedDB and fetches all data.
 */
window.onload = function() {
    const openRequest = indexedDB.open(DB_NAME, DB_VERSION);

    openRequest.onupgradeneeded = (event) => {
        const dbInstance = event.target.result;
        for (const [storeName, options] of Object.entries(DataModels)) {
            if (!dbInstance.objectStoreNames.contains(storeName)) {
                dbInstance.createObjectStore(storeName, options);
            }
        }
    };

    openRequest.onsuccess = (event) => {
        db = event.target.result;
        fetchData(db);
    };

    openRequest.onerror = (event) => {
        showMessage('Failed to open IndexedDB. Please ensure your browser supports it.', 'error');
        console.error('IndexedDB error:', event.target.error);
    };
}

/**
 * Fetches all data from IndexedDB on startup.
 */
function fetchData(dbInstance) {
    if (!dbInstance) return;

    try {
        const transaction = dbInstance.transaction(['trades', 'sessions', 'streaks', 'dailyStatus'], 'readonly');
        const tradesStore = transaction.objectStore('trades');
        const sessionsStore = transaction.objectStore('sessions');
        const streaksStore = transaction.objectStore('streaks');
        const dailyStatusStore = transaction.objectStore('dailyStatus');
        
        Promise.all([
            new Promise(resolve => {
                const request = tradesStore.getAll();
                request.onsuccess = () => resolve(request.result);
            }),
            new Promise(resolve => {
                const request = sessionsStore.getAll();
                request.onsuccess = () => resolve(request.result);
            }),
            new Promise(resolve => {
                const request = streaksStore.getAll();
                request.onsuccess = () => resolve(request.result);
            }),
            new Promise(resolve => {
                const request = dailyStatusStore.get(new Date().toLocaleDateString('en-US'));
                request.onsuccess = () => resolve(request.result);
            })
        ]).then(([allTrades, allSessions, allStreaks, todayStatus]) => {
            trades = allTrades;
            sessions = allSessions;
            dailyUnlocked = todayStatus ? todayStatus.unlocked : false;
            determineCurrentSession(allSessions);
            calculateStreaks(allSessions, allStreaks);
            totalBalance = 1000 + trades.reduce((sum, trade) => sum + (parseFloat(trade.profitLoss) || 0), 0);
            renderPage();
        });
    } catch (e) {
        showMessage('Failed to fetch initial data.', 'error');
        console.error(e);
    }
}

/**
 * Calculates the daily and session win streaks.
 */
function calculateStreaks(allSessions, allStreaks) {
    const today = new Date().toLocaleDateString('en-US');
    const todaySessions = allSessions.filter(s => s.date === today);
    const lastCompletedSession = [...todaySessions].reverse().find(s => s.trades.length > 0 && (s.winCount - s.lossCount) >= WIN_LOSS_THRESHOLD);
    
    let dailyStreakCount = 0;
    const sortedDates = allStreaks.map(s => new Date(s.date)).sort((a, b) => a - b);
    let lastDate = null;
    for (const date of sortedDates) {
        if (!lastDate || new Date(date).getDate() === lastDate.getDate() + 1) {
            dailyStreakCount++;
        } else {
            dailyStreakCount = 1;
        }
        lastDate = date;
    }

    let currentSessionWinStreak = 0;
    if (lastCompletedSession) {
        const lastSessionTrades = lastCompletedSession.trades;
        for (let i = lastSessionTrades.length - 1; i >= 0; i--) {
            if (lastSessionTrades[i].result === 'Win') {
                currentSessionWinStreak++;
            } else {
                break;
            }
        }
    }

    streak.dailyWinStreak = dailyStreakCount;
    streak.currentSessionWinStreak = currentSessionWinStreak;
}

/**
 * Determines the current active session or creates a new one.
 */
function determineCurrentSession(allSessions) {
    const today = new Date().toLocaleDateString('en-US');
    const yesterday = new Date(Date.now() - 86400000).toLocaleDateString('en-US');
    const yesterdaySessions = allSessions.filter(s => s.date === yesterday);
    const todaySessions = allSessions.filter(s => s.date === today);
    
    const yesterdayCompleted = yesterdaySessions.filter(s => (s.winCount - s.lossCount) >= WIN_LOSS_THRESHOLD).length === SESSIONS_PER_DAY;

    if (yesterdayCompleted || dailyUnlocked) {
        let activeSession = todaySessions.find(s => (s.winCount - s.lossCount) < WIN_LOSS_THRESHOLD);

        if (!activeSession && todaySessions.length < SESSIONS_PER_DAY) {
            const newSession = {
                date: today,
                startTime: Date.now(),
                trades: [],
                profit: 0,
                winCount: 0,
                lossCount: 0,
                sessionNumber: todaySessions.length + 1,
            };
            saveSession(newSession);
            currentSession = newSession;
        } else if (activeSession) {
            currentSession = activeSession;
        } else {
            currentSession = null;
        }
    } else {
        currentSession = null;
    }
}

/**
 * Manually unlocks the new day.
 */
function unlockNewDay() {
    const today = new Date().toLocaleDateString('en-US');
    const transaction = db.transaction(['dailyStatus'], 'readwrite');
    const store = transaction.objectStore('dailyStatus');
    const dailyStatus = { date: today, unlocked: true };
    const request = store.put(dailyStatus);

    request.onsuccess = () => {
        dailyUnlocked = true;
        showMessage('New day unlocked! You can now start new sessions.', 'success');
        startNewSession();
    };
    request.onerror = (e) => console.error("Failed to unlock new day", e);
}

/**
 * Creates a new session if possible.
 */
function startNewSession() {
    const today = new Date().toLocaleDateString('en-US');
    const todaySessions = sessions.filter(s => s.date === today);
    const completedSessions = todaySessions.filter(s => (s.winCount - s.lossCount) >= WIN_LOSS_THRESHOLD).length;

    if (completedSessions < SESSIONS_PER_DAY || dailyUnlocked) {
        const newSession = {
            date: today,
            startTime: Date.now(),
            trades: [],
            profit: 0,
            winCount: 0,
            lossCount: 0,
            sessionNumber: todaySessions.length + 1,
        };
        saveSession(newSession);
        currentSession = newSession;
        renderPage();
        showMessage('New session started!', 'success');
    } else {
        showMessage('Daily session limit reached. You can unlock a new day to continue.', 'info');
    }
}


/**
 * Adds a trade to the current session and updates the database.
 */
function addTrade(trade) {
    if (!db || !currentSession) {
        showMessage('No active session. Daily limit reached or database not ready.', 'error');
        return;
    }

    const newTrade = { ...trade, timestamp: Date.now(), sessionId: currentSession.id };
    const updatedSession = { ...currentSession };
    updatedSession.trades.push(newTrade);

    const profitLossAmount = parseFloat(newTrade.profitLoss) || 0;
    
    if (newTrade.result === 'Win') {
        updatedSession.profit += profitLossAmount;
        updatedSession.winCount++;
        totalBalance += profitLossAmount; // Correctly add to totalBalance on win
        showMessage('Trade won! Great job!', 'success');
        showConfetti();
    } else {
        updatedSession.profit -= profitLossAmount;
        updatedSession.lossCount++;
        totalBalance -= profitLossAmount; // Correctly subtract from totalBalance on loss
        showMessage('Trade lost. Stay focused!', 'info');
    }

    try {
        const transaction = db.transaction(['trades', 'sessions', 'streaks', 'dailyStatus'], 'readwrite');
        const tradesStore = transaction.objectStore('trades');
        const sessionsStore = transaction.objectStore('sessions');
        const streaksStore = transaction.objectStore('streaks');
        const dailyStatusStore = transaction.objectStore('dailyStatus');

        Promise.all([
            new Promise(resolve => { const req = tradesStore.add(newTrade); req.onsuccess = () => resolve(req.result); }),
            new Promise(resolve => { const req = sessionsStore.put(updatedSession); req.onsuccess = () => resolve(req.result); })
        ]).then(() => {
            trades.push(newTrade);
            sessions = sessions.map(s => s.id === updatedSession.id ? updatedSession : s);
            currentSession = updatedSession;
            
            if (newTrade.result === 'Win') {
                streak.currentSessionWinStreak++;
            } else {
                streak.currentSessionWinStreak = 0;
            }

            // Check for marginal win/loss
            const sessionTradeResults = currentSession.trades.map(t => t.result);
            const consecutiveWins = sessionTradeResults.slice(-WIN_LOSS_THRESHOLD).every(result => result === 'Win');
            const consecutiveLosses = sessionTradeResults.slice(-WIN_LOSS_THRESHOLD).every(result => result === 'Loss');
            
            if (consecutiveWins) {
                showCustomModal('Congratulations!', `You've reached a marginal win of ${WIN_LOSS_THRESHOLD}! Great job!`, 'success');
                navigateTo('dashboard');
            } else if (consecutiveLosses) {
                showCustomModal('Unlucky!', `You've had a marginal loss of ${WIN_LOSS_THRESHOLD}. Take a break and come back with a clear mind.`, 'error');
                navigateTo('dashboard');
            }

            if ((updatedSession.winCount - updatedSession.lossCount) >= WIN_LOSS_THRESHOLD) {
                const todaySessions = sessions.filter(s => s.date === updatedSession.date);
                const allSessionsCompleted = todaySessions.filter(s => (s.winCount - s.lossCount) >= WIN_LOSS_THRESHOLD).length === SESSIONS_PER_DAY;

                if (allSessionsCompleted) {
                    showMessage('Daily sessions complete! Great work!', 'success');
                    const today = new Date().toLocaleDateString('en-US');
                    streaksStore.get(today).onsuccess = (event) => {
                        let dailyStreakDoc = event.target.result;
                        if (!dailyStreakDoc) {
                            streaksStore.add({ date: today, winSessions: 1 });
                        } else {
                            dailyStreakDoc.winSessions++;
                            streaksStore.put(dailyStreakDoc);
                        }
                        fetchData(db); // Re-fetch data to reflect updated state
                    };
                } else {
                    showMessage('Session complete! Time for a break.', 'success');
                }
            }
            renderPage(); // Re-render the page after updating state
        });
    } catch (e) {
        showMessage('Failed to save trade.', 'error');
        console.error(e);
    }
}

/**
 * Saves a new session to the database.
 */
function saveSession(session) {
    if (!db) return;
    const transaction = db.transaction(['sessions'], 'readwrite');
    const store = transaction.objectStore('sessions');
    const request = store.add(session);
    request.onsuccess = (event) => {
        session.id = event.target.result;
        sessions.push(session);
    };
    request.onerror = (e) => console.error("Failed to save session", e);
}

/**
 * Displays a temporary message to the user.
 */
function showMessage(text, type) {
    const container = document.getElementById('message-container');
    container.innerHTML = `<div class="message-box ${type === 'success' ? 'bg-green-500 text-white' : type === 'error' ? 'bg-red-500 text-white' : 'bg-blue-500 text-white'}">${text}</div>`;
    setTimeout(() => {
        container.innerHTML = '';
    }, 3000);
}

/**
 * Shows a temporary confetti effect.
 */
function showConfetti() {
    const container = document.getElementById('confetti-container');
    container.innerHTML = '';
    for (let i = 0; i < 200; i++) {
        const confetti = document.createElement('div');
        confetti.className = 'confetti';
        confetti.style.top = `${Math.random() * 100}vh`;
        confetti.style.left = `${Math.random() * 100}vw`;
        confetti.style.animationDelay = `-${Math.random() * 5}s`;
        container.appendChild(confetti);
    }
    setTimeout(() => {
        container.innerHTML = '';
    }, 3000);
}

/**
 * Shows a custom modal with a message and a close button.
 */
function showCustomModal(title, message, type) {
    const modalContainer = document.getElementById('modal-container');
    modalContainer.innerHTML = `
        <div class="fixed inset-0 bg-gray-600 bg-opacity-50 flex items-center justify-center z-50">
            <div class="bg-white dark:bg-gray-800 p-6 rounded-lg shadow-lg max-w-sm w-full text-center transform transition-all">
                <h3 class="text-xl font-bold mb-4 ${type === 'success' ? 'text-green-500' : 'text-red-500'}">${title}</h3>
                <p class="mb-6">${message}</p>
                <button onclick="closeCustomModal()" class="bg-blue-500 hover:bg-blue-600 text-white px-4 py-2 rounded-md transition-colors">Close</button>
            </div>
        </div>
    `;
    modalContainer.classList.remove('hidden');
}

/**
 * Hides the custom modal.
 */
function closeCustomModal() {
    const modalContainer = document.getElementById('modal-container');
    modalContainer.innerHTML = '';
    modalContainer.classList.add('hidden');
}

/**
 * Renders the current page content.
 */
function renderPage() {
    const content = document.getElementById('app-content');
    switch (currentPage) {
        case 'dashboard':
            content.innerHTML = renderDashboard();
            break;
        case 'add-trade':
            content.innerHTML = renderAddTradePage();
            setupAddTradeForm();
            break;
        case 'journal':
            content.innerHTML = renderJournalPage();
            setupJournalFilters();
            setupPDFExport();
            break;
        case 'strategy':
            content.innerHTML = renderStrategyPage();
            renderLatexFormulas();
            break;
    }
}

/**
 * Helper function to navigate to a new page.
 */
function navigateTo(page) {
    currentPage = page;
    renderPage();
}

/**
 * Renders the Dashboard page content.
 */
function renderDashboard() {
    const totalProfit = trades.reduce((sum, trade) => sum + (parseFloat(trade.profitLoss) || 0), 0);
    const today = new Date().toLocaleDateString('en-US');
    const dailyProfit = trades.filter(trade => new Date(trade.timestamp).toLocaleDateString('en-US') === today).reduce((sum, trade) => sum + (parseFloat(trade.profitLoss) || 0), 0);
    const dailyWins = trades.filter(trade => new Date(trade.timestamp).toLocaleDateString('en-US') === today && trade.result === 'Win').length;
    const todaySessions = sessions.filter(s => s.date === today);
    const totalCompletedSessions = sessions.filter(s => (s.winCount - s.lossCount) >= WIN_LOSS_THRESHOLD).length;
    const getWeekNumber = (date) => {
        const d = new Date(date);
        d.setHours(0, 0, 0, 0);
        d.setDate(d.getDate() + 4 - (d.getDay() || 7));
        const yearStart = new Date(d.getFullYear(), 0, 1);
        return Math.ceil((((d - yearStart) / 86400000) + 1) / 7);
    };
    const currentWeekNumber = getWeekNumber(Date.now());
    const weeklyProfit = trades.filter(trade => getWeekNumber(trade.timestamp) === currentWeekNumber).reduce((sum, trade) => sum + (parseFloat(trade.profitLoss) || 0), 0);
    const achievements = [
        { name: "First Win", icon: "✨", condition: trades.filter(t => t.result === 'Win').length >= 1 },
        { name: "First Session Complete", icon: "🏆", condition: sessions.filter(s => (s.winCount - s.lossCount) >= WIN_LOSS_THRESHOLD).length >= 1 },
        { name: "5 Wins", icon: "⭐", condition: trades.filter(t => t.result === 'Win').length >= 5 },
        { name: "2 Sessions Today", icon: "✌️", condition: sessions.filter(s => s.date === today && (s.winCount - s.lossCount) >= WIN_LOSS_THRESHOLD).length === SESSIONS_PER_DAY },
        { name: "5-Trade Streak", icon: "🔥", condition: streak.currentSessionWinStreak >= 5 },
    ];
    const allSessionsCompleted = todaySessions.filter(s => (s.winCount - s.lossCount) >= WIN_LOSS_THRESHOLD).length === SESSIONS_PER_DAY;
    const sessionProgressWidth = currentSession ? `${((currentSession.winCount - currentSession.lossCount) / WIN_LOSS_THRESHOLD) * 100}%` : '0%';
    const sessionProgressBarColor = currentSession ? `hsl(${((currentSession.winCount - currentSession.lossCount) / WIN_LOSS_THRESHOLD) * 120}, 70%, 50%)` : 'var(--border-color)';
    const dailyProgressWidth = Math.min(100, (todaySessions.filter(s => (s.winCount - s.lossCount) >= WIN_LOSS_THRESHOLD).length / SESSIONS_PER_DAY) * 100);
    const weeklyProgressWidth = Math.min(100, (weeklyProfit / (parseFloat(strategyData.weeklyBreakdown[currentWeekNumber - 1]?.perWeek.replace('$', '') || 1))) * 100);
    const monthlyProgressWidth = Math.min(100, (totalProfit / parseFloat(strategyData.monthTotal.replace('$', '').replace(',', '')) || 1) * 100);
    const sessionsThisMonth = sessions.filter(s => new Date(s.date).getMonth() === new Date().getMonth()).length;
    const monthlySessionsProgress = Math.min(100, (sessionsThisMonth / MONTHLY_SESSION_GOAL) * 100);

    return `
        <div class="p-6 md:p-10 space-y-8 max-w-7xl mx-auto">
            <h1 class="text-3xl md:text-4xl font-bold mb-6 text-center">Dashboard</h1>
            
            <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-6">
                <div class="p-6 bg-white dark:bg-gray-800 rounded-2xl shadow-lg transform transition-transform duration-300 hover:scale-105">
                    <div class="flex items-center justify-between mb-2">
                        <h2 class="text-lg font-semibold text-gray-700 dark:text-gray-300">Total Balance</h2>
                        <svg class="w-8 h-8 text-green-500" fill="currentColor" viewBox="0 0 24 24"><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm1 15h-2v-4h-2V9h4c1.1 0 2 .9 2 2v2c0 1.1-.9 2-2 2zM9 11h2v2H9v-2z"/></svg>
                    </div>
                    <p class="text-4xl font-bold text-gray-900 dark:text-white">$${totalBalance.toFixed(2)}</p>
                </div>
                <div class="p-6 bg-white dark:bg-gray-800 rounded-2xl shadow-lg transform transition-transform duration-300 hover:scale-105">
                    <div class="flex items-center justify-between mb-2">
                        <h2 class="text-lg font-semibold text-gray-700 dark:text-gray-300">Total Profit</h2>
                        <svg class="w-8 h-8 text-blue-500" fill="currentColor" viewBox="0 0 24 24"><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm-1 15.5V14h-2v-2h2V9.5L15.5 13 11 17.5z"/></svg>
                    </div>
                    <p class="text-4xl font-bold text-gray-900 dark:text-white">$${totalProfit.toFixed(2)}</p>
                </div>
                <div class="p-6 bg-white dark:bg-gray-800 rounded-2xl shadow-lg transform transition-transform duration-300 hover:scale-105">
                    <div class="flex items-center justify-between mb-2">
                        <h2 class="text-lg font-semibold text-gray-700 dark:text-gray-300">Total Sessions</h2>
                        <svg class="w-8 h-8 text-yellow-500" fill="currentColor" viewBox="0 0 24 24"><path d="M19 3h-2v1h-2V3h-2v1h-2V3h-2v1H5V3H3c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h18c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2zm0 16H5V8h14v11zM7 10h5v5H7z"/></svg>
                    </div>
                    <p class="text-4xl font-bold text-gray-900 dark:text-white">${sessions.length}</p>
                </div>
            </div>

            <div class="bg-gradient-to-br from-blue-100 to-blue-200 dark:from-blue-800 dark:to-blue-900 p-6 rounded-2xl shadow-xl space-y-4">
                <h2 class="text-2xl md:text-3xl font-bold text-blue-800 dark:text-blue-200 text-center">Today's Performance</h2>
                <div class="grid grid-cols-1 sm:grid-cols-3 gap-4 text-center">
                    <div class="p-4 bg-white dark:bg-gray-700 rounded-xl shadow">
                        <p class="text-2xl md:text-3xl font-bold text-green-600 dark:text-green-400">$${dailyProfit.toFixed(2)}</p>
                        <p class="text-sm text-gray-600 dark:text-gray-400">Daily Profit</p>
                    </div>
                    <div class="p-4 bg-white dark:bg-gray-700 rounded-xl shadow">
                        <p class="text-2xl md:text-3xl font-bold text-green-600 dark:text-green-400">${dailyWins}</p>
                        <p class="text-sm text-gray-600 dark:text-gray-400">Daily Wins</p>
                    </div>
                    <div class="p-4 bg-white dark:bg-gray-700 rounded-xl shadow">
                        <p class="text-2xl md:text-3xl font-bold text-red-600 dark:text-red-400">${trades.filter(trade => new Date(trade.timestamp).toLocaleDateString('en-US') === today && trade.result === 'Loss').length}</p>
                        <p class="text-sm text-gray-600 dark:text-gray-400">Daily Losses</p>
                    </div>
                </div>
            </div>

            <div class="space-y-6">
                <h2 class="text-2xl font-bold text-center">Progress</h2>

                <div>
                    <div class="flex justify-between items-center mb-1">
                        <span class="text-lg font-medium">Current Session Progress</span>
                        <span class="text-sm text-gray-500">${currentSession ? currentSession.trades.length : 0} / ${WIN_LOSS_THRESHOLD * 2} Trades</span>
                    </div>
                    <div class="w-full bg-gray-200 dark:bg-gray-700 rounded-full h-2.5">
                        <div class="h-2.5 rounded-full" style="width: ${sessionProgressWidth}; background-color: ${sessionProgressBarColor};"></div>
                    </div>
                </div>

                <div>
                    <div class="flex justify-between items-center mb-1">
                        <span class="text-lg font-medium">Daily Sessions Completed</span>
                        <span class="text-sm text-gray-500">${todaySessions.filter(s => (s.winCount - s.lossCount) >= WIN_LOSS_THRESHOLD).length} / ${SESSIONS_PER_DAY}</span>
                    </div>
                    <div class="w-full bg-gray-200 dark:bg-gray-700 rounded-full h-2.5">
                        <div class="h-2.5 rounded-full bg-green-500" style="width: ${dailyProgressWidth}%;"></div>
                    </div>
                </div>

                <div>
                    <div class="flex justify-between items-center mb-1">
                        <span class="text-lg font-medium">Weekly Goal Progress</span>
                        <span class="text-sm text-gray-500">$${weeklyProfit.toFixed(2)} / ${strategyData.weeklyBreakdown[currentWeekNumber - 1]?.perWeek || 'N/A'}</span>
                    </div>
                    <div class="w-full bg-gray-200 dark:bg-gray-700 rounded-full h-2.5">
                        <div class="h-2.5 rounded-full bg-yellow-500" style="width: ${weeklyProgressWidth}%;"></div>
                    </div>
                </div>
            </div>

            <div class="flex flex-col sm:flex-row justify-center gap-4 mt-8">
                <button onclick="navigateTo('add-trade')" class="w-full sm:w-auto px-6 py-3 bg-blue-600 text-white rounded-xl font-bold hover:bg-blue-700 transition-colors transform hover:scale-105 shadow-lg">
                    Add New Trade
                </button>
                ${allSessionsCompleted && !dailyUnlocked ? `
                    <button onclick="unlockNewDay()" class="w-full sm:w-auto px-6 py-3 bg-indigo-600 text-white rounded-xl font-bold hover:bg-indigo-700 transition-colors transform hover:scale-105 shadow-lg">
                        Unlock Next Day
                    </button>
                ` : ''}
                ${!currentSession && dailyUnlocked && !allSessionsCompleted ? `
                    <button onclick="startNewSession()" class="w-full sm:w-auto px-6 py-3 bg-purple-600 text-white rounded-xl font-bold hover:bg-purple-700 transition-colors transform hover:scale-105 shadow-lg">
                        Start New Session
                    </button>
                ` : ''}
            </div>
            
            <div class="bg-gray-100 dark:bg-gray-900 p-6 rounded-2xl shadow-inner">
                <h2 class="text-2xl font-bold mb-4 text-center">Achievements</h2>
                <div class="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-4">
                    ${achievements.map(ach => `
                        <div class="flex flex-col items-center justify-center p-4 rounded-xl text-center transition-all duration-200 ${ach.condition ? 'bg-green-200 dark:bg-green-700' : 'bg-gray-300 dark:bg-gray-600'}" title="${ach.name}">
                            <div class="text-4xl mb-2">${ach.icon}</div>
                            <span class="text-sm font-semibold">${ach.name}</span>
                        </div>
                    `).join('')}
                </div>
            </div>
        </div>
    `;
}

/**
 * Renders the Add Trade page content.
 */
function renderAddTradePage() {
    return `
        <div class="p-6 md:p-10 max-w-2xl mx-auto">
            <h1 class="text-3xl font-bold mb-6 text-center">Add New Trade</h1>
            <div class="bg-white dark:bg-gray-800 p-6 rounded-2xl shadow-lg">
                ${currentSession ? `
                    <div class="mb-4 p-4 rounded-xl bg-blue-100 dark:bg-blue-900 text-blue-800 dark:text-blue-200 font-medium">
                        Session: #${currentSession.sessionNumber} | Win/Loss: ${currentSession.winCount} / ${currentSession.lossCount}
                    </div>
                ` : `
                    <div class="mb-4 p-4 rounded-xl bg-red-100 dark:bg-red-900 text-red-800 dark:text-red-200 font-medium">
                        No active session. Go to the Dashboard to start one.
                    </div>
                `}
                <form id="addTradeForm" class="space-y-4">
                    <div>
                        <label for="pair" class="block text-sm font-medium text-gray-700 dark:text-gray-300">Pair</label>
                        <input type="text" id="pair" name="pair" class="mt-1 block w-full rounded-md border-gray-300 shadow-sm focus:border-blue-500 focus:ring-blue-500 dark:bg-gray-700 dark:border-gray-600 dark:text-white p-2" required>
                    </div>
                    <div>
                        <label for="result" class="block text-sm font-medium text-gray-700 dark:text-gray-300">Result</label>
                        <select id="result" name="result" class="mt-1 block w-full rounded-md border-gray-300 shadow-sm focus:border-blue-500 focus:ring-blue-500 dark:bg-gray-700 dark:border-gray-600 dark:text-white p-2" required>
                            <option value="">Select...</option>
                            <option value="Win">Win</option>
                            <option value="Loss">Loss</option>
                        </select>
                    </div>
                    <div>
                        <label for="profitLoss" class="block text-sm font-medium text-gray-700 dark:text-gray-300">Profit/Loss Amount ($)</label>
                        <input type="number" id="profitLoss" name="profitLoss" step="0.01" class="mt-1 block w-full rounded-md border-gray-300 shadow-sm focus:border-blue-500 focus:ring-blue-500 dark:bg-gray-700 dark:border-gray-600 dark:text-white p-2" required>
                    </div>
                    <div>
                        <label for="notes" class="block text-sm font-medium text-gray-700 dark:text-gray-300">Notes</label>
                        <textarea id="notes" name="notes" rows="4" class="mt-1 block w-full rounded-md border-gray-300 shadow-sm focus:border-blue-500 focus:ring-blue-500 dark:bg-gray-700 dark:border-gray-600 dark:text-white p-2"></textarea>
                    </div>
                    <div class="flex justify-center">
                        <button type="submit" class="px-6 py-3 bg-green-600 text-white rounded-xl font-bold hover:bg-green-700 transition-colors transform hover:scale-105 shadow-lg">
                            Log Trade
                        </button>
                    </div>
                </form>
            </div>
        </div>
    `;
}

/**
 * Sets up the event listener for the add trade form.
 */
function setupAddTradeForm() {
    const form = document.getElementById('addTradeForm');
    if (form) {
        form.addEventListener('submit', function(event) {
            event.preventDefault();
            const pair = document.getElementById('pair').value;
            const result = document.getElementById('result').value;
            const profitLoss = document.getElementById('profitLoss').value;
            const notes = document.getElementById('notes').value;

            addTrade({ pair, result, profitLoss, notes });
            form.reset();
        });
    }
}

/**
 * Renders the Journal page.
 */
function renderJournalPage() {
    return `
        <div class="p-6 md:p-10 max-w-7xl mx-auto">
            <h1 class="text-3xl md:text-4xl font-bold mb-6 text-center">Trade Journal</h1>
            
            <div class="flex flex-col md:flex-row justify-between items-center mb-6 space-y-4 md:space-y-0">
                <div class="flex items-center space-x-2">
                    <label for="filter-result" class="text-sm font-medium text-gray-700 dark:text-gray-300">Filter by Result:</label>
                    <select id="filter-result" class="rounded-md border-gray-300 shadow-sm dark:bg-gray-700 dark:border-gray-600 dark:text-white p-2">
                        <option value="All">All</option>
                        <option value="Win">Win</option>
                        <option value="Loss">Loss</option>
                    </select>
                </div>
                <div class="flex items-center space-x-2">
                    <label for="filter-pair" class="text-sm font-medium text-gray-700 dark:text-gray-300">Filter by Pair:</label>
                    <input type="text" id="filter-pair" placeholder="e.g., USD/JPY" class="rounded-md border-gray-300 shadow-sm dark:bg-gray-700 dark:border-gray-600 dark:text-white p-2">
                </div>
                <button id="export-pdf-btn" class="px-4 py-2 bg-red-600 text-white rounded-md hover:bg-red-700 transition-colors">
                    Export to PDF
                </button>
            </div>

            <div id="trade-list" class="space-y-4">
                ${renderTradeList(trades)}
            </div>
        </div>
    `;
}

/**
 * Renders the list of trades based on a given array.
 */
function renderTradeList(tradesToRender) {
    if (tradesToRender.length === 0) {
        return `<p class="text-center text-gray-500 mt-10">No trades logged yet.</p>`;
    }

    return tradesToRender.map(trade => `
        <div class="p-4 rounded-xl shadow-md transition-shadow duration-200 hover:shadow-lg ${trade.result === 'Win' ? 'bg-green-50 dark:bg-green-900/40' : 'bg-red-50 dark:bg-red-900/40'}">
            <div class="flex justify-between items-center mb-2">
                <span class="text-lg font-semibold">${trade.pair}</span>
                <span class="text-sm font-bold ${trade.result === 'Win' ? 'text-green-600 dark:text-green-400' : 'text-red-600 dark:text-red-400'}">${trade.result}</span>
            </div>
            <p class="text-sm text-gray-600 dark:text-gray-400 mb-2">${new Date(trade.timestamp).toLocaleString()}</p>
            <p class="text-2xl font-bold mb-2 ${parseFloat(trade.profitLoss) >= 0 ? 'text-green-600 dark:text-green-400' : 'text-red-600 dark:text-red-400'}">$${(parseFloat(trade.profitLoss) || 0).toFixed(2)}</p>
            <p class="text-gray-700 dark:text-gray-300">${trade.notes || 'No notes.'}</p>
        </div>
    `).join('');
}

/**
 * Sets up event listeners for journal page filters.
 */
function setupJournalFilters() {
    const filterResult = document.getElementById('filter-result');
    const filterPair = document.getElementById('filter-pair');
    const tradeList = document.getElementById('trade-list');

    const applyFilters = () => {
        const resultValue = filterResult.value;
        const pairValue = filterPair.value.toLowerCase();
        
        const filteredTrades = trades.filter(trade => {
            const resultMatch = resultValue === 'All' || trade.result === resultValue;
            const pairMatch = pairValue === '' || trade.pair.toLowerCase().includes(pairValue);
            return resultMatch && pairMatch;
        });
        tradeList.innerHTML = renderTradeList(filteredTrades);
    };

    filterResult.addEventListener('change', applyFilters);
    filterPair.addEventListener('input', applyFilters);
}

/**
 * Sets up PDF export functionality.
 */
function setupPDFExport() {
    const exportBtn = document.getElementById('export-pdf-btn');
    if (exportBtn) {
        exportBtn.addEventListener('click', () => {
            const doc = new jspdf.jsPDF();
            let y = 10;
            const margin = 10;
            const lineHeight = 7;

            doc.text("Trading Journal Report", margin, y);
            y += lineHeight * 2;

            trades.forEach(trade => {
                doc.text(`Pair: ${trade.pair}`, margin, y);
                y += lineHeight;
                doc.text(`Result: ${trade.result}`, margin, y);
                y += lineHeight;
                doc.text(`Profit/Loss: $${trade.profitLoss}`, margin, y);
                y += lineHeight;
                doc.text(`Date: ${new Date(trade.timestamp).toLocaleString()}`, margin, y);
                y += lineHeight;
                doc.text(`Notes: ${trade.notes}`, margin, y);
                y += lineHeight * 2;
            });
            doc.save("trading_journal.pdf");
        });
    }
}

/**
 * Renders the Strategy page.
 */
function renderStrategyPage() {
    const formatSection = (title, items) => `
        <div class="p-6 bg-white dark:bg-gray-800 rounded-2xl shadow-lg">
            <h3 class="text-2xl font-bold mb-4">${title}</h3>
            <div class="space-y-4">
                ${items.map(item => `
                    <div class="p-4 bg-gray-100 dark:bg-gray-700 rounded-xl shadow-sm">
                        <h4 class="text-lg font-semibold">${item.name}</h4>
                        <p class="text-gray-700 dark:text-gray-300 mt-1">${item.description || ''}</p>
                        ${item.formula ? `<div class="mt-2 text-sm font-mono"><span class="font-bold">Formula:</span> <span class="latex-formula">${item.formula}</span></div>` : ''}
                    </div>
                `).join('')}
            </div>
        </div>
    `;

    const formatBreakdown = (items) => `
        <div class="p-6 bg-white dark:bg-gray-800 rounded-2xl shadow-lg">
            <h3 class="text-2xl font-bold mb-4">Weekly Profit Breakdown</h3>
            <div class="overflow-x-auto">
                <table class="min-w-full divide-y divide-gray-200 dark:divide-gray-700">
                    <thead class="bg-gray-50 dark:bg-gray-700">
                        <tr>
                            <th class="px-6 py-3 text-left text-xs font-medium text-gray-500 dark:text-gray-300 uppercase tracking-wider">Week</th>
                            <th class="px-6 py-3 text-left text-xs font-medium text-gray-500 dark:text-gray-300 uppercase tracking-wider">Per Trade</th>
                            <th class="px-6 py-3 text-left text-xs font-medium text-gray-500 dark:text-gray-300 uppercase tracking-wider">Per Session</th>
                            <th class="px-6 py-3 text-left text-xs font-medium text-gray-500 dark:text-gray-300 uppercase tracking-wider">Per Day</th>
                            <th class="px-6 py-3 text-left text-xs font-medium text-gray-500 dark:text-gray-300 uppercase tracking-wider">Per Week</th>
                        </tr>
                    </thead>
                    <tbody class="bg-white divide-y divide-gray-200 dark:bg-gray-800 dark:divide-gray-700">
                        ${items.map(item => `
                            <tr>
                                <td class="px-6 py-4 whitespace-nowrap">${item.week}</td>
                                <td class="px-6 py-4 whitespace-nowrap">${item.perTrade}</td>
                                <td class="px-6 py-4 whitespace-nowrap">${item.perSession}</td>
                                <td class="px-6 py-4 whitespace-nowrap">${item.perDay}</td>
                                <td class="px-6 py-4 whitespace-nowrap">${item.perWeek}</td>
                            </tr>
                        `).join('')}
                    </tbody>
                </table>
            </div>
            <div class="mt-6 p-4 bg-blue-100 dark:bg-blue-900 rounded-xl text-blue-800 dark:text-blue-200 text-center font-bold text-xl">
                Monthly Total Goal: ${strategyData.monthTotal}
            </div>
        </div>
    `;

    return `
        <div class="p-6 md:p-10 space-y-8 max-w-5xl mx-auto">
            <h1 class="text-3xl md:text-4xl font-bold text-center">My Strategy</h1>
            
            <div class="p-6 bg-gradient-to-br from-purple-100 to-indigo-100 dark:from-purple-800 dark:to-indigo-800 rounded-2xl shadow-lg text-center">
                <h2 class="text-2xl font-bold mb-2">Core Concept</h2>
                <p class="text-lg text-gray-800 dark:text-gray-200">${strategyData.coreConcept}</p>
            </div>

            ${formatSection("Strategy Hierarchy", strategyData.hierarchy)}
            ${formatSection("Noise Filters", strategyData.noiseFilters)}
            ${formatSection("Congestion Filters", strategyData.congestionFilters)}
            ${formatBreakdown(strategyData.weeklyBreakdown)}

            <script src="https://cdn.jsdelivr.net/npm/katex@0.13.18/dist/katex.min.js" xintegrity="sha384-zTBybF3lTq6c0o/R1A6kI4vE6S3p/G4g/K1Mh6qD6eN9R5w1N0Kz7/G8E9B6x6vA=" crossorigin="anonymous"></script>
            <link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/katex@0.13.18/dist/katex.min.css" xintegrity="sha384-NlJpQ2Gk8C8S1Mv5P/J3P2g5l5B6/X9/kR4l4o6J/Qp8Q7G8e9O/W6g/X9/w8Q7g=" crossorigin="anonymous">
            <script src="https://cdn.jsdelivr.net/npm/katex@0.13.18/dist/contrib/auto-render.min.js" xintegrity="sha384-yS+B+pLqO0D0R5Wl/tA4o2t3f5+Y/J7Gj0eK5g+g0t8Ww=" crossorigin="anonymous"></script>
            <script src="https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js"></script>
        </div>
    `;
}

/**
 * Renders LaTeX formulas using KaTeX.
 */
function renderLatexFormulas() {
    renderMathInElement(document.body, {
        delimiters: [
            { left: "$$", right: "$$", display: true },
            { left: "\\[", right: "\\]", display: true },
            { left: "$", right: "$", display: false },
            { left: "\\(", right: "\\)", display: false }
        ],
        trust: true
    });
}