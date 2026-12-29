const Brain = require('../../src/brain');
const ConfigManager = require('../../src/config');

/** A brain under way, whose voice and logbook only record */
const setup = (t, config = {}) => {
    const said = [];
    const logged = [];
    const world = { vessel: {}, notifications: [], alerts: [], position: null };
    const app = {
        debug() {}, error() {}, getDataDirPath: () => '/nonexistent',
        setPluginError: (m) => { world.pluginError = m; }, setPluginStatus: (m) => { world.pluginError = null; world.status = m; },
        getSelfPath: (p) => (p === 'navigation.position' ? world.position : undefined),
        getPath: () => world.vessels || {}, selfId: 'me', handleMessage() {}, subscriptionmanager: { subscribe() {} }
    };
    const brain = new Brain(app, config, {
        signalkProvider: {
            getVesselData: () => world.vessel, getNotifications: () => world.notifications,
            getCourseData: () => world.course || null, writePath() {}, _getSelfPath: () => undefined,
            isAnswered: (path) => (world.answered || []).includes(path)
        },
        memoryManager: {
            getContext: () => ({}), addAlert: (a) => { world.alerts.push(a); return a; }, wasRecentlySent: () => false,
            addNavigationEntry() {}
        },
        llm: { isConnected: () => true, processAlert: () => new Promise(() => {}), generateDualOutput: async () => { world.llm = (world.llm || 0) + 1; return { speech: 'cause', text: 'cause' }; } },
        voice: {
            speak: (text, o = {}) => { said.push([text, o.priority]); },
            announce: (text, priority) => { said.push([text, priority]); },
            canBeHeard: () => world.silent !== true
        },
        configManager: new ConfigManager(app, { language: 'en' }),
        logbookManager: { logAnalysis: async (type, data) => { logged.push([type, data]); } }
    });
    t.after(() => Object.values(brain.timers).forEach(timer => clearInterval(timer)));
    brain.state.started = true;
    brain.state.mode = 'sailing';
    brain.modeManager.setMode('sailing', 'user');
    return { brain, world, said, logged };
};

module.exports = { setup };
