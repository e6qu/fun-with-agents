// Mock functions for the test runner (18.3 step 5): jest's and vitest's
// `fn` and `spyOn` with `mock.calls`, `mock.results` and the `mock*` methods,
// and node:test's MockTracker with `fn`, `method`, `getter` and `setter`.
//
// Replacing a module (`vi.mock`, `jest.mock`, `mock.module`) and fake timers
// are not here, and say so when called.

/** An expression: `function (sandbox)` that returns `{ fn, spyOn, registry }` and sets `sandbox.newMockTracker`. */
export const MOCKS: string = String.raw`function (sandbox) {
  var all = [];
  var order = 0;

  // A jest or vitest mock function. original is what mockRestore puts back, for a spy.
  function fn(implementation, label, restore) {
    var queued = [];
    var current = implementation;
    var name = label === undefined ? 'spy' : label;
    var state;
    function freshState() {
      state = { calls: [], results: [], settledResults: [], instances: [], contexts: [], invocationCallOrder: [], lastCall: undefined };
    }
    freshState();
    var mock = function () {
      var args = Array.prototype.slice.call(arguments);
      order += 1;
      state.calls.push(args);
      state.lastCall = args;
      state.contexts.push(this);
      state.instances.push(new.target === undefined ? this : undefined);
      state.invocationCallOrder.push(order);
      var at = state.results.length;
      state.results.push({ type: 'incomplete', value: undefined });
      var use = queued.length > 0 ? queued.shift() : current;
      try {
        var value;
        if (use === undefined) value = undefined;
        else if (new.target !== undefined) value = Reflect.construct(use, args, new.target);
        else value = use.apply(this, args);
        if (new.target !== undefined && (value === null || typeof value !== 'object')) value = this;
        state.results[at] = { type: 'return', value: value };
        if (value !== null && (typeof value === 'object' || typeof value === 'function') && typeof value.then === 'function') {
          state.settledResults[at] = { type: 'incomplete', value: undefined };
          value.then(function (v) { state.settledResults[at] = { type: 'fulfilled', value: v }; }, function (e) { state.settledResults[at] = { type: 'rejected', value: e }; });
        } else {
          state.settledResults[at] = { type: 'fulfilled', value: value };
        }
        if (new.target !== undefined) state.instances[at] = value;
        return value;
      } catch (error) {
        state.results[at] = { type: 'throw', value: error };
        throw error;
      }
    };
    Object.defineProperty(mock, 'mock', { get: function () { return state; } });
    mock._isMockFunction = true;
    mock.getMockName = function () { return name; };
    mock.mockName = function (value) { name = value; return mock; };
    mock.getMockImplementation = function () { return current; };
    mock.mockImplementation = function (use) { current = use; return mock; };
    mock.mockImplementationOnce = function (use) { queued.push(use); return mock; };
    mock.mockReturnValue = function (value) { return mock.mockImplementation(function () { return value; }); };
    mock.mockReturnValueOnce = function (value) { return mock.mockImplementationOnce(function () { return value; }); };
    mock.mockResolvedValue = function (value) { return mock.mockImplementation(function () { return Promise.resolve(value); }); };
    mock.mockResolvedValueOnce = function (value) { return mock.mockImplementationOnce(function () { return Promise.resolve(value); }); };
    mock.mockRejectedValue = function (value) { return mock.mockImplementation(function () { return Promise.reject(value); }); };
    mock.mockRejectedValueOnce = function (value) { return mock.mockImplementationOnce(function () { return Promise.reject(value); }); };
    mock.mockReturnThis = function () { return mock.mockImplementation(function () { return this; }); };
    mock.mockClear = function () { freshState(); return mock; };
    mock.mockReset = function () { freshState(); queued = []; current = restore === undefined ? undefined : implementation; return mock; };
    mock.mockRestore = function () { mock.mockReset(); if (restore !== undefined) restore(); return mock; };
    mock.withImplementation = function (use, callback) {
      var before = current;
      current = use;
      var result;
      try { result = callback(); } catch (error) { current = before; throw error; }
      if (result !== null && typeof result === 'object' && typeof result.then === 'function') return result.then(function (value) { current = before; return value; }, function (error) { current = before; throw error; });
      current = before;
      return mock;
    };
    all.push(mock);
    return mock;
  }

  function spyOn(object, key, access) {
    if (object === null || (typeof object !== 'object' && typeof object !== 'function')) throw new TypeError('Cannot spy on ' + sandbox.describeType(object) + ': it is not an object');
    var owner = object;
    while (owner !== null && !Object.prototype.hasOwnProperty.call(owner, key)) owner = Object.getPrototypeOf(owner);
    if (owner === null) throw new TypeError('Cannot spy on the property ' + String(key) + ': it does not exist');
    var descriptor = Object.getOwnPropertyDescriptor(owner, key);
    var own = owner === object;
    var restore = function () {
      if (own) Object.defineProperty(object, key, descriptor);
      else delete object[key];
    };
    if (access === 'get' || access === 'set') {
      var original = descriptor[access];
      if (typeof original !== 'function') throw new TypeError('Cannot spy on the ' + (access === 'get' ? 'getter' : 'setter') + ' of ' + String(key) + ': it has none');
      var accessor = fn(original, String(key), restore);
      var next = { configurable: true, enumerable: descriptor.enumerable };
      next.get = access === 'get' ? accessor : descriptor.get;
      next.set = access === 'set' ? accessor : descriptor.set;
      Object.defineProperty(object, key, next);
      return accessor;
    }
    var value = descriptor.get !== undefined ? descriptor.get.call(object) : descriptor.value;
    if (typeof value !== 'function') throw new TypeError('Cannot spy on ' + String(key) + ': it is ' + sandbox.describeType(value) + ', not a function');
    if (value._isMockFunction === true) return value;
    var spy = fn(function () { return new.target !== undefined ? Reflect.construct(value, arguments, new.target) : value.apply(this, arguments); }, String(key), restore);
    Object.defineProperty(object, key, { configurable: true, enumerable: descriptor.enumerable, writable: true, value: spy });
    return spy;
  }

  var registry = {
    reset: function () { all = []; },
    clearAll: function () { all.forEach(function (mock) { mock.mockClear(); }); },
    resetAll: function () { all.forEach(function (mock) { mock.mockReset(); }); },
    restoreAll: function () { all.slice().reverse().forEach(function (mock) { mock.mockRestore(); }); },
    isMock: function (value) { return typeof value === 'function' && value._isMockFunction === true; },
  };

  // --- node:test's MockTracker ----------------------------------------------------------------

  function newMockTracker() {
    var made = [];
    function nodeFn(original, implementation, options) {
      if (original !== null && typeof original === 'object' && implementation === undefined) { options = original; original = undefined; }
      if (implementation !== null && typeof implementation === 'object') { options = implementation; implementation = undefined; }
      if (original === undefined) original = function () {};
      var use = implementation === undefined ? original : implementation;
      var times = options && options.times !== undefined ? options.times : Infinity;
      var once = {};
      var calls = [];
      var restoreTo = null;
      var context = {
        get calls() { return calls.slice(); },
        callCount: function () { return calls.length; },
        mockImplementation: function (next) { use = next; },
        mockImplementationOnce: function (next, onCall) { once[onCall === undefined ? calls.length : onCall] = next; },
        resetCalls: function () { calls = []; },
        restore: function () { use = original; if (restoreTo !== null) restoreTo(); },
      };
      var mocked = function () {
        var args = Array.prototype.slice.call(arguments);
        var index = calls.length;
        var chosen = Object.prototype.hasOwnProperty.call(once, index) ? once[index] : index < times ? use : original;
        delete once[index];
        var call = { arguments: args, error: undefined, result: undefined, stack: new Error(), target: new.target, this: this };
        calls.push(call);
        try {
          call.result = new.target !== undefined ? Reflect.construct(chosen, args, new.target) : chosen.apply(this, args);
          return call.result;
        } catch (error) {
          call.error = error;
          throw error;
        }
      };
      Object.defineProperty(mocked, 'name', { value: original.name });
      Object.defineProperty(mocked, 'length', { value: original.length });
      mocked.mock = context;
      mocked._restoreTo = function (restore) { restoreTo = restore; };
      made.push(context);
      return mocked;
    }
    function method(object, key, implementation, options) {
      if (implementation !== null && typeof implementation === 'object') { options = implementation; implementation = undefined; }
      options = options || {};
      var owner = object;
      while (owner !== null && !Object.prototype.hasOwnProperty.call(owner, key)) owner = Object.getPrototypeOf(owner);
      if (owner === null) throw sandbox.typeError('ERR_INVALID_ARG_VALUE', 'The argument \'methodName\' must be a method. Received ' + String(key));
      var descriptor = Object.getOwnPropertyDescriptor(owner, key);
      var accessor = options.getter ? 'get' : options.setter ? 'set' : null;
      var original = accessor !== null ? descriptor[accessor] : descriptor.value;
      if (typeof original !== 'function') throw sandbox.typeError('ERR_INVALID_ARG_VALUE', 'The argument \'methodName\' must be a method. Received ' + String(key));
      var mocked = nodeFn(original, implementation, options);
      var next = Object.assign({}, descriptor);
      if (accessor !== null) next[accessor] = mocked;
      else next.value = mocked;
      Object.defineProperty(object, key, Object.assign(next, { configurable: true }));
      mocked._restoreTo(function () {
        if (owner === object) Object.defineProperty(object, key, descriptor);
        else delete object[key];
      });
      return mocked;
    }
    return {
      fn: nodeFn,
      method: method,
      getter: function (object, key, implementation, options) { return method(object, key, implementation, Object.assign({}, options, { getter: true })); },
      setter: function (object, key, implementation, options) { return method(object, key, implementation, Object.assign({}, options, { setter: true })); },
      module: sandbox.unavailable('mock.module()', 'the sandbox does not replace modules; pass the dependency in, or mock its methods'),
      property: sandbox.unavailable('mock.property()', 'not yet in the sandbox; use mock.getter()'),
      timers: {
        enable: sandbox.unavailable('mock.timers.enable()', 'the sandbox\'s clock is virtual already, so a test that waits a minute takes no time; fake timers are not yet there'),
        tick: sandbox.unavailable('mock.timers.tick()', 'fake timers are not yet in the sandbox'),
        runAll: sandbox.unavailable('mock.timers.runAll()', 'fake timers are not yet in the sandbox'),
        setTime: sandbox.unavailable('mock.timers.setTime()', 'fake timers are not yet in the sandbox'),
        reset: function () {},
      },
      reset: function () { made.forEach(function (context) { context.restore(); context.resetCalls(); }); made = []; },
      restoreAll: function () { made.forEach(function (context) { context.restore(); }); },
    };
  }
  sandbox.newMockTracker = newMockTracker;

  return { fn: fn, spyOn: spyOn, registry: registry };
}`;
