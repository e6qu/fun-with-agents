// node:child_process, node:cluster and node:worker_threads in the test
// runner (18.3 step 5). The sandbox has neither processes nor threads, but a
// module that only imports them, as many libraries do at the top, loads: what
// they start fails when it is started, saying so.

const NO_PROCESSES = 'the sandbox has no processes';
const NO_THREADS = 'the sandbox has no threads';

/** node:child_process. */
export const NODE_CHILD_PROCESS: string = String.raw`function (require, sandbox) {
  var exports = {};
  ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork'].forEach(function (name) {
    exports[name] = sandbox.unavailable('child_process.' + name + '()', ${JSON.stringify(NO_PROCESSES)});
  });
  exports.ChildProcess = sandbox.unavailable('new ChildProcess()', ${JSON.stringify(NO_PROCESSES)});
  return exports;
}`;

/** node:cluster: this is the primary, and it has no workers. */
export const NODE_CLUSTER: string = String.raw`function (require, sandbox) {
  var EventEmitter = require('events');
  var cluster = new EventEmitter();
  cluster.isPrimary = true;
  cluster.isMaster = true;
  cluster.isWorker = false;
  cluster.workers = {};
  cluster.settings = {};
  cluster.SCHED_NONE = 1;
  cluster.SCHED_RR = 2;
  cluster.schedulingPolicy = cluster.SCHED_RR;
  cluster.fork = sandbox.unavailable('cluster.fork()', ${JSON.stringify(NO_PROCESSES)});
  cluster.setupPrimary = sandbox.unavailable('cluster.setupPrimary()', ${JSON.stringify(NO_PROCESSES)});
  cluster.setupMaster = sandbox.unavailable('cluster.setupMaster()', ${JSON.stringify(NO_PROCESSES)});
  cluster.disconnect = sandbox.unavailable('cluster.disconnect()', ${JSON.stringify(NO_PROCESSES)});
  return cluster;
}`;

/** node:worker_threads: this is the main thread, and it starts no others. */
export const NODE_WORKER_THREADS: string = String.raw`function (require, sandbox) {
  var environment = new Map();
  var exports = {
    isMainThread: true,
    parentPort: null,
    workerData: null,
    threadId: 0,
    resourceLimits: {},
    SHARE_ENV: Symbol.for('nodejs.worker_threads.SHARE_ENV'),
    getEnvironmentData: function (key) { return environment.get(key); },
    setEnvironmentData: function (key, value) {
      if (value === undefined) environment.delete(key);
      else environment.set(key, value);
    },
  };
  ['Worker', 'MessageChannel', 'MessagePort', 'BroadcastChannel'].forEach(function (name) {
    exports[name] = sandbox.unavailable('new ' + name + '()', ${JSON.stringify(NO_THREADS)});
  });
  exports.receiveMessageOnPort = sandbox.unavailable('receiveMessageOnPort()', ${JSON.stringify(NO_THREADS)});
  return exports;
}`;
