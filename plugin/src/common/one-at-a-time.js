/**
 * One run at a time: an LLM generation may outlast the period of the timer
 * that started it. A call made meanwhile gets the run in progress.
 */
const oneAtATime = (run) => {
    let running = null;
    return () => {
        running ??= Promise.resolve(run()).finally(() => { running = null; });
        return running;
    };
};

module.exports = oneAtATime;
