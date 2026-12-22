import { comparableName } from "./vendor/pi-codemode/names.js";

export const EMPTY_FROZEN_TOOLS = Object.freeze([]);
export const segmentsOf = (name) => name.split("__").map(comparableName);
export const MODEL_METHODS = Object.freeze([
	"getModelsOfType",
	"getAvailableOfType",
	"getModelOfType",
	"classify",
	"generateImages",
]);
const DISCOVERY_GLOBALS = ["api", "searchTools", "describeTool", "describeNamespace"];
const startsWithSegments = (segments, start) => start.every((segment, index) => segments[index] === segment);

function missingToolError(property, names, label = "tools", apiPrefix = "", hasPending = false) {
	const wanted = comparableName(property);
	const exact = names.filter((name) => comparableName(name) === wanted);
	const close =
		exact.length > 0
			? exact
			: names.filter(
					(name) =>
						wanted.length > 0 &&
						(comparableName(name).includes(wanted) || wanted.includes(comparableName(name))),
				);
	let message = `${label}.${property} does not exist.`;
	if (close.length > 0) {
		message += ` Did you mean ${close.slice(0, 5).map((name) => `${label}.${name}`).join(", ")}?`;
	} else if (names.length === 0 && !hasPending) {
		message += " No external or MCP tools are currently available in this session.";
	} else if (names.length > 0 && names.length <= 20) {
		message += ` Available: ${names.join(", ")}.`;
	}
	if (label !== "models" && (names.length > 0 || hasPending)) {
		message += ` await api("${apiPrefix}${property}") shows the APIs it may mean.`;
	}
	message += ` Check for a member with "${property}" in ${label}.`;
	return new TypeError(message);
}

/**
 * Shared guard for `tools` and nested namespace proxies: resolves exact or unique
 * case/punctuation-insensitive members, falls back to sub-namespaces/pending namespaces,
 * and throws a helpful TypeError naming close matches otherwise.
 */
function resolveGuardedMember(property, { names, lookupExact, fallback, label, apiPrefix, hasPending }) {
	const direct = lookupExact(property);
	if (direct !== undefined) return direct;
	const wanted = comparableName(property);
	const exact = names.filter((name) => comparableName(name) === wanted);
	if (exact.length === 1) return lookupExact(exact[0]);
	const found = fallback(property);
	if (found !== undefined) return found;
	throw missingToolError(property, names, label, apiPrefix, hasPending);
}

/**
 * Define `tools`, `models`, `ALL_TOOLS`, `api`, `searchTools`, `describeTool`, and `describeNamespace`
 * on a REPL context, wired to the active cell span and IPC host bridge.
 */
export function defineToolGlobals(context, { getSpan, requireActiveBridge, invokeHost }) {
	function getToolCaller(span, name) {
		let fn = span.callers.get(name);
		if (!fn) {
			fn = async (args = {}) => {
				if (span.settled) {
					throw new Error("Node REPL cell has already finished; tool calls cannot run outside an active cell");
				}
				return invokeHost(span, { kind: "tool", name, args: args ?? {} });
			};
			span.callers.set(name, fn);
		}
		return fn;
	}

	function pendingOf(span, prefix) {
		const pendingNamespaces = span.pendingNamespaces;
		if (pendingNamespaces.length === 0) return undefined;
		const segments = segmentsOf(prefix);
		let under;
		for (const namespace of pendingNamespaces) {
			const below = segments.length > namespace.segments.length && startsWithSegments(segments, namespace.segments);
			if (below && (under === undefined || namespace.segments.length > under.segments.length)) under = namespace;
		}
		if (under === undefined && !pendingNamespaces.some((namespace) => startsWithSegments(namespace.segments, segments))) {
			return undefined;
		}
		const label = `tools.${prefix}`;
		const target =
			under === undefined
				? () => {}
				: getToolCaller(span, [under.name, ...prefix.split("__").slice(under.segments.length)].join("__"));
		return new Proxy(target, {
			get(object, property, receiver) {
				if (typeof property !== "string" || property === "then" || property === "toJSON") return undefined;
				if (under !== undefined && property in object) return Reflect.get(object, property, receiver);
				const found = namespaceOf(span, `${prefix}__${property}`);
				if (found === undefined) throw new TypeError(`${label}.${property} does not exist.`);
				return found;
			},
			apply(object, self, args) {
				if (under !== undefined) return Reflect.apply(object, self, args);
				throw new TypeError(`${label} is a namespace, not a tool: call one of its tools, ${label}.<tool>(args).`);
			},
		});
	}

	function namespaceOf(span, prefix) {
		if (span.namespaceCache.has(prefix)) return span.namespaceCache.get(prefix);
		const members = () => {};
		const keys = [];
		const segments = segmentsOf(prefix);
		span.toolIdentifiers.forEach((name, index) => {
			if (span.toolSegments[index].length <= segments.length || !startsWithSegments(span.toolSegments[index], segments)) return;
			const key = name.split("__").slice(segments.length).join("__");
			if (keys.includes(key)) return;
			keys.push(key);
			Object.defineProperty(members, key, { value: getToolCaller(span, name), enumerable: true });
		});
		const label = `tools.${prefix}`;
		const value =
			keys.length === 0
				? pendingOf(span, prefix)
				: new Proxy(Object.freeze(members), {
						get(object, property, receiver) {
							if (
								typeof property !== "string" ||
								property in Object.prototype ||
								property === "then" ||
								property === "toJSON"
							) {
								return Reflect.get(object, property, receiver);
							}
							return resolveGuardedMember(property, {
								names: keys,
								lookupExact: (name) => (name in object ? Reflect.get(object, name, receiver) : undefined),
								fallback: (prop) => namespaceOf(span, `${prefix}__${prop}`),
								label,
								apiPrefix: `${prefix}__`,
								hasPending: span.pendingNamespaces.length > 0,
							});
						},
						apply() {
							throw new TypeError(
								`${label} is a namespace, not a tool: call one of its tools, ${label}.${keys[0]}(args). await api("${prefix}") shows them.`,
							);
						},
					});
		span.namespaceCache.set(prefix, value);
		return value;
	}

	const toolsProxy = new Proxy(Object.create(null), {
		get(_target, property) {
			if (typeof property !== "string" || property === "then" || property === "toJSON") return undefined;
			if (property in Object.prototype) return Reflect.get(Object.prototype, property);
			const span = requireActiveBridge(`tools.${property}`);
			return resolveGuardedMember(property, {
				names: span.toolIdentifiers,
				lookupExact: (name) => (span.toolNameSet.has(name) ? getToolCaller(span, name) : undefined),
				fallback: (prop) => namespaceOf(span, prop),
				label: "tools",
				apiPrefix: "",
				hasPending: span.pendingNamespaces.length > 0,
			});
		},
		has(_target, property) {
			if (typeof property !== "string") return false;
			const span = getSpan();
			return Boolean(span && !span.settled && span.toolNameSet.has(property));
		},
		ownKeys() {
			const span = getSpan();
			return span && !span.settled ? [...span.toolIdentifiers] : [];
		},
		getOwnPropertyDescriptor(_target, property) {
			if (typeof property !== "string") return undefined;
			const span = getSpan();
			if (!span || span.settled || !span.toolNameSet.has(property)) return undefined;
			return { enumerable: true, configurable: true, value: toolsProxy[property] };
		},
	});

	// A saved method can be reused in later cells. Resolve the active span at call time.
	const models = Object.create(null);
	for (const name of MODEL_METHODS) {
		models[name] = async (...args) => invokeHost(requireActiveBridge(`models.${name}()`), { kind: "model", name, args });
	}
	const modelProxy = new Proxy(Object.freeze(models), {
		get(target, property) {
			if (typeof property !== "string" || property === "then" || property === "toJSON" || property in Object.prototype) {
				return target[property];
			}
			return resolveGuardedMember(property, {
				names: MODEL_METHODS,
				lookupExact: (name) => target[name],
				fallback: () => undefined,
				label: "models",
			});
		},
	});

	const discoveryDescriptors = Object.fromEntries(
		DISCOVERY_GLOBALS.map((name) => [
			name,
			{
				value: (...args) => invokeHost(requireActiveBridge(`${name}()`), { kind: "discover", global: name, args }),
				enumerable: true,
				configurable: true,
			},
		]),
	);

	Object.defineProperties(context, {
		models: { value: modelProxy, writable: true, enumerable: true, configurable: true },
		tools: { value: toolsProxy, enumerable: true, configurable: true },
		ALL_TOOLS: { get: () => getSpan()?.allTools ?? EMPTY_FROZEN_TOOLS, enumerable: true, configurable: true },
		...discoveryDescriptors,
	});
}
