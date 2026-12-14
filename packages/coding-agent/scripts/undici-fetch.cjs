"use strict";

// Node bundle only. Undici's fetch entry wires up Dispatcher.prototype without
// the mock, snapshot and cache APIs. Keep the pool factories on that same copy.
const Client = require("undici/lib/dispatcher/client.js");
const Pool = require("undici/lib/dispatcher/pool.js");
const runtime = require("undici/index-fetch.js");
const { EnvHttpProxyAgent, getGlobalDispatcher, setGlobalDispatcher } = runtime;
const { CloseEvent, ErrorEvent, MessageEvent, EventSource } = runtime;

module.exports = {
	Client,
	Pool,
	EnvHttpProxyAgent,
	getGlobalDispatcher,
	setGlobalDispatcher,
	install() {
		// Keep the same web globals and order as undici.install(), not every index-fetch export.
		Object.assign(globalThis, {
			fetch: runtime.fetch,
			Headers: runtime.Headers,
			Response: runtime.Response,
			Request: runtime.Request,
			FormData: runtime.FormData,
			WebSocket: runtime.WebSocket,
			CloseEvent,
			ErrorEvent,
			MessageEvent,
			EventSource,
		});
	},
};
