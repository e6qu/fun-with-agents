// node:events in the test runner (18.3 step 5): EventEmitter as Node has it,
// with `once` as a promise, and EventTarget and Event for the globals.

/** A built-in module of the runner: `function (require, sandbox)` returning its exports. */
export const NODE_EVENTS: string = String.raw`function (require, sandbox) {
  var errorMonitor = Symbol('events.errorMonitor');

  function EventEmitter(options) {
    EventEmitter.init.call(this, options);
  }
  EventEmitter.init = function () {
    if (this._events === undefined || this._events === Object.getPrototypeOf(this)._events) {
      this._events = Object.create(null);
      this._eventsCount = 0;
    }
    this._maxListeners = this._maxListeners || undefined;
  };
  EventEmitter.defaultMaxListeners = 10;
  EventEmitter.errorMonitor = errorMonitor;
  EventEmitter.captureRejections = false;

  function checkListener(listener) {
    if (typeof listener !== 'function') throw sandbox.typeError('ERR_INVALID_ARG_TYPE', 'The "listener" argument must be of type function. Received ' + sandbox.describeType(listener));
  }
  function events(emitter) {
    if (emitter._events === undefined) EventEmitter.init.call(emitter);
    return emitter._events;
  }
  function add(emitter, type, listener, prepend) {
    checkListener(listener);
    var all = events(emitter);
    if (all.newListener !== undefined) emitter.emit('newListener', type, listener.listener ? listener.listener : listener);
    var list = all[type];
    if (list === undefined) { all[type] = [listener]; emitter._eventsCount++; }
    else if (prepend) list.unshift(listener);
    else list.push(listener);
    return emitter;
  }
  function onceWrapper(emitter, type, listener) {
    var state = { fired: false };
    var wrapped = function () {
      if (state.fired) return undefined;
      state.fired = true;
      emitter.removeListener(type, wrapped);
      return listener.apply(emitter, arguments);
    };
    wrapped.listener = listener;
    return wrapped;
  }

  var proto = EventEmitter.prototype;
  proto._events = undefined;
  proto._eventsCount = 0;
  proto._maxListeners = undefined;
  proto.setMaxListeners = function (n) { this._maxListeners = n; return this; };
  proto.getMaxListeners = function () { return this._maxListeners === undefined ? EventEmitter.defaultMaxListeners : this._maxListeners; };
  proto.emit = function (type) {
    var args = Array.prototype.slice.call(arguments, 1);
    var all = events(this);
    if (type === 'error' && all[errorMonitor] !== undefined) this.emit.apply(this, [errorMonitor].concat(args));
    var list = all[type];
    if (list === undefined) {
      if (type === 'error') {
        var error = args[0];
        if (error instanceof Error) throw error;
        var wrapped = new Error('Unhandled error. (' + String(error) + ')');
        wrapped.code = 'ERR_UNHANDLED_ERROR';
        wrapped.context = error;
        throw wrapped;
      }
      return false;
    }
    var copy = list.slice();
    for (var i = 0; i < copy.length; i++) copy[i].apply(this, args);
    return true;
  };
  proto.addListener = function (type, listener) { return add(this, type, listener, false); };
  proto.on = proto.addListener;
  proto.prependListener = function (type, listener) { return add(this, type, listener, true); };
  proto.once = function (type, listener) { checkListener(listener); return this.on(type, onceWrapper(this, type, listener)); };
  proto.prependOnceListener = function (type, listener) { checkListener(listener); return this.prependListener(type, onceWrapper(this, type, listener)); };
  proto.removeListener = function (type, listener) {
    checkListener(listener);
    var all = events(this);
    var list = all[type];
    if (list === undefined) return this;
    for (var i = list.length - 1; i >= 0; i--) {
      if (list[i] === listener || list[i].listener === listener) {
        list.splice(i, 1);
        if (list.length === 0) { delete all[type]; this._eventsCount--; }
        if (all.removeListener !== undefined) this.emit('removeListener', type, listener);
        break;
      }
    }
    return this;
  };
  proto.off = proto.removeListener;
  proto.removeAllListeners = function (type) {
    var all = events(this);
    if (type === undefined) { this._events = Object.create(null); this._eventsCount = 0; return this; }
    if (all[type] !== undefined) { delete all[type]; this._eventsCount--; }
    return this;
  };
  proto.listeners = function (type) {
    var list = events(this)[type];
    return list === undefined ? [] : list.map(function (l) { return l.listener || l; });
  };
  proto.rawListeners = function (type) {
    var list = events(this)[type];
    return list === undefined ? [] : list.slice();
  };
  proto.listenerCount = function (type, listener) {
    var list = events(this)[type];
    if (list === undefined) return 0;
    if (listener === undefined) return list.length;
    return list.filter(function (l) { return l === listener || l.listener === listener; }).length;
  };
  proto.eventNames = function () { return Reflect.ownKeys(events(this)); };

  EventEmitter.EventEmitter = EventEmitter;
  EventEmitter.listenerCount = function (emitter, type) { return emitter.listenerCount(type); };
  EventEmitter.getEventListeners = function (emitter, type) { return typeof emitter.listeners === 'function' ? emitter.listeners(type) : []; };
  EventEmitter.setMaxListeners = function () {};
  EventEmitter.getMaxListeners = function (emitter) { return emitter.getMaxListeners(); };
  EventEmitter.once = function (emitter, type, options) {
    return new Promise(function (resolve, reject) {
      if (typeof emitter.addEventListener === 'function') {
        emitter.addEventListener(type, function (event) { resolve([event]); }, { once: true });
        return;
      }
      var onError;
      var listener = function () {
        if (onError !== undefined) emitter.removeListener('error', onError);
        resolve(Array.prototype.slice.call(arguments));
      };
      if (type !== 'error') {
        onError = function (error) { emitter.removeListener(type, listener); reject(error); };
        emitter.once('error', onError);
      }
      emitter.once(type, listener);
      if (options && options.signal) options.signal.addEventListener('abort', function () { reject(options.signal.reason); });
    });
  };
  EventEmitter.on = function (emitter, type) {
    var queue = [];
    var waiting = [];
    var failed;
    emitter.on(type, function () {
      var args = Array.prototype.slice.call(arguments);
      if (waiting.length > 0) waiting.shift().resolve({ value: args, done: false });
      else queue.push(args);
    });
    if (type !== 'error') emitter.on('error', function (error) { failed = error; if (waiting.length > 0) waiting.shift().reject(error); });
    var iterator = {
      next: function () {
        if (queue.length > 0) return Promise.resolve({ value: queue.shift(), done: false });
        if (failed !== undefined) return Promise.reject(failed);
        return new Promise(function (resolve, reject) { waiting.push({ resolve: resolve, reject: reject }); });
      },
      return: function () { return Promise.resolve({ value: undefined, done: true }); },
    };
    iterator[Symbol.asyncIterator] = function () { return iterator; };
    return iterator;
  };

  // --- EventTarget and Event, as the web platform has them -----------------------------

  function Event(type, options) {
    this.type = String(type);
    this.bubbles = !!(options && options.bubbles);
    this.cancelable = !!(options && options.cancelable);
    this.composed = !!(options && options.composed);
    this.defaultPrevented = false;
    this.target = null;
    this.currentTarget = null;
    this.timeStamp = sandbox.clock();
    this._stop = false;
  }
  Event.prototype.preventDefault = function () { if (this.cancelable) this.defaultPrevented = true; };
  Event.prototype.stopPropagation = function () {};
  Event.prototype.stopImmediatePropagation = function () { this._stop = true; };
  Event.prototype.composedPath = function () { return this.target === null ? [] : [this.target]; };

  function CustomEvent(type, options) {
    Event.call(this, type, options);
    this.detail = options && options.detail !== undefined ? options.detail : null;
  }
  CustomEvent.prototype = Object.create(Event.prototype);
  CustomEvent.prototype.constructor = CustomEvent;

  function EventTarget() {
    Object.defineProperty(this, '_listeners', { value: {}, enumerable: false, writable: true });
  }
  EventTarget.prototype.addEventListener = function (type, listener, options) {
    if (listener === null || listener === undefined) return;
    if (this._listeners === undefined) EventTarget.call(this);
    var list = this._listeners[type] || (this._listeners[type] = []);
    for (var i = 0; i < list.length; i++) if (list[i].listener === listener) return;
    var once = typeof options === 'object' && options !== null && options.once === true;
    list.push({ listener: listener, once: once });
    var self = this;
    if (typeof options === 'object' && options !== null && options.signal) options.signal.addEventListener('abort', function () { self.removeEventListener(type, listener); });
  };
  EventTarget.prototype.removeEventListener = function (type, listener) {
    if (this._listeners === undefined) return;
    var list = this._listeners[type];
    if (list === undefined) return;
    for (var i = 0; i < list.length; i++) if (list[i].listener === listener) { list.splice(i, 1); return; }
  };
  EventTarget.prototype.dispatchEvent = function (event) {
    if (this._listeners === undefined) EventTarget.call(this);
    event.target = this;
    event.currentTarget = this;
    var list = (this._listeners[event.type] || []).slice();
    for (var i = 0; i < list.length && !event._stop; i++) {
      var entry = list[i];
      if (entry.once) this.removeEventListener(event.type, entry.listener);
      try {
        if (typeof entry.listener === 'function') entry.listener.call(this, event);
        else entry.listener.handleEvent(event);
      } catch (error) {
        sandbox.uncaught(error);
      }
    }
    var handler = this['on' + event.type];
    if (typeof handler === 'function' && !event._stop) handler.call(this, event);
    event.currentTarget = null;
    return !event.defaultPrevented;
  };

  EventEmitter.Event = Event;
  EventEmitter.CustomEvent = CustomEvent;
  EventEmitter.EventTarget = EventTarget;
  EventEmitter.addAbortListener = function (signal, listener) {
    signal.addEventListener('abort', listener, { once: true });
    return { dispose: function () { signal.removeEventListener('abort', listener); } };
  };
  return EventEmitter;
}`;
