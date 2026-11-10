import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { keccak_256 } from "@noble/hashes/sha3";
import { bytesToHex } from "@noble/hashes/utils";
import { ALLOWLIST } from "../src/allowlist.js";
import { screenGetGas, screenPlanSwap } from "../src/checks.js";
import { checkGetGas, checkPlanSwap, getGas, planSwap } from "../src/index.js";
import type { GetGasInput, PlanSwapInput } from "../src/index.js";

type Verdict = { result: "pass"; output?: Record<string, unknown> } | { result: "fail"; rule: string };

interface Vector {
	name: string;
	tool: "plan_swap" | "get_gas";
	request: Record<string, unknown>;
	response: Record<string, unknown>;
	context?: { nowSec?: number };
	expect: Verdict;
}

const file = JSON.parse(readFileSync(new URL("./fixtures/vectors.json", import.meta.url), "utf8")) as { allowlistVersion: string; vectors: Vector[] };
const vectors = file.vectors;

function verdict(v: Vector): Verdict {
	const out = v.tool === "plan_swap" ? screenPlanSwap(v.request as PlanSwapInput, v.response) : screenGetGas(v.request as GetGasInput, v.response, v.context?.nowSec);
	const error = out.error as { code?: unknown; message?: unknown } | undefined;
	if (error?.code === "address_not_allowed" && typeof error.message === "string") {
		expect(error.message).not.toContain("malformed");
		expect(Object.keys(out)).toEqual(["error"]);
		return { result: "fail", rule: error.message.slice(0, 2) };
	}
	return v.expect.result === "pass" && v.expect.output !== undefined ? { result: "pass", output: out } : { result: "pass" };
}

const keccak = (text: string | Uint8Array) => `0x${bytesToHex(keccak_256(text))}`;
const hex = (h: string) => Uint8Array.from(Buffer.from(h.replace(/^0x/, ""), "hex"));
const P = "(address,address,uint256,uint256,uint256,address,address,uint16,bool)";
const SIGNATURES: Record<string, string> = {
	swapWithBlob: `swapWithBlob(${P},bytes)`,
	swapMeasuredWithBlobV1: `swapMeasuredWithBlobV1(${P},(uint256,uint256),bytes)`,
	crossChainSwap: `crossChainSwap(${P},(uint256,uint256),bytes,bytes32,uint256,address,address,uint256,bytes,bytes)`,
	crossChainSwapNative: `crossChainSwapNative(${P},(uint256,uint256),bytes,bytes32,uint256,address,address,uint256,bytes,bytes)`,
	bridgeToken: "bridgeToken(address,uint256,bytes32,uint256,address,address,uint256,address,uint16,bytes,bytes)",
	deposit: "deposit()",
	withdraw: "withdraw(uint256)",
	depositNative: "depositNative(address,address,bytes32,address,uint256,bytes32,uint256,uint256,bytes32,uint32,uint32,uint32,bytes)",
};
const SPOKE_DEPOSIT = "deposit(bytes32,bytes32,bytes32,bytes32,uint256,uint256,uint256,bytes32,uint32,uint32,uint32,bytes)";

describe("shared vectors", () => {
	it("cover every rule, live probes and the pinned table version", () => {
		const rules = new Set(vectors.flatMap((v) => (v.expect.result === "fail" ? [v.expect.rule] : [])));
		expect([...rules].sort()).toEqual(["G1", "G2", "G3", "G4", "P1", "P2", "P3", "P4", "P5", "P6"]);
		expect(vectors.filter((v) => v.name.startsWith("live ")).length).toBeGreaterThanOrEqual(30);
		expect(file.allowlistVersion).toBe(ALLOWLIST.version);
	});

	it.each(vectors.map((v) => [v.name, v] as const))("%s", (_name, v) => {
		expect(verdict(v)).toEqual(v.expect);
	});
});

describe("refusal messages", () => {
	it.each([
		["native messaging fee on a shell swap", "P5: this route takes no native messaging fee"],
		["toChainId as a string", "P2: the destination chain is not on the allowlist"],
		["toChainId as a fraction", "P2: the destination chain is not on the allowlist"],
		["gas chainId as a string", "G1: the delivery chain is not on the allowlist"],
		["gas payChainId as a string", "G1: the pay chain is not on the allowlist"],
	])("%s", (name, message) => {
		const v = vectors.find((x) => x.name === name) as Vector;
		const r = v.tool === "plan_swap" ? checkPlanSwap(v.request as PlanSwapInput, v.response) : checkGetGas(v.request as GetGasInput, v.response, v.context?.nowSec);
		expect(r).toEqual({ ok: false, rule: message.slice(0, 2), message });
	});
});

describe("pinned allowlist", () => {
	it("recomputes both clone init code hashes from the templates", () => {
		for (const kind of ["swap", "cross_chain"] as const) {
			const spec = ALLOWLIST.gas[kind];
			const code = `3d602d80600a3d3981f3363d3d373d3d3d363d73${spec.template.slice(2).toLowerCase()}5af43d82803e903d91602b57fd5bf3`;
			expect(keccak(hex(code))).toBe(spec.initCodeHash);
		}
	});

	it("names each selector after its function signature", () => {
		for (const chain of Object.values(ALLOWLIST.chains)) {
			for (const target of Object.values(chain.targets) as { role: string; selectors: Record<string, string> }[]) {
				for (const [selector, name] of Object.entries(target.selectors)) {
					const signature = target.role === "across_spoke_pool" ? SPOKE_DEPOSIT : SIGNATURES[name];
					expect(signature, name).toBeDefined();
					expect(keccak(signature as string).slice(0, 10)).toBe(selector);
				}
			}
		}
	});

	it("gives every lane its rails, with the chain id as the Across destination id", () => {
		for (const [from, chain] of Object.entries(ALLOWLIST.chains)) {
			const lanes = chain.lanes as Record<string, Record<string, number>>;
			expect(Object.keys(lanes).sort()).toEqual(Object.keys(ALLOWLIST.chains).filter((id) => id !== from).sort());
			for (const [to, rails] of Object.entries(lanes)) {
				for (const id of ["0xf6c86ecb0564cd8d732c9d68c369fbc03a0c351db7419e70be166d26a2ed4916", "0xa28bababc0e2b0c1c28d78d20a75d5ef0afd16dc155828d76a2bf6b97805d328"]) expect(rails[id], `${from}>${to}`).toBe(Number(to));
				if (chain.gasPay !== null) expect(rails[chain.gasPay.railId]).toBe(Number(to));
			}
		}
	});

	it("lists six targets on every chain and gas payment on five", () => {
		expect(Object.keys(ALLOWLIST.chains).sort()).toEqual(["1", "10", "137", "42161", "56", "8453"]);
		for (const chain of Object.values(ALLOWLIST.chains)) expect(Object.keys(chain.targets)).toHaveLength(6);
		expect(Object.entries(ALLOWLIST.chains).filter(([, c]) => c.gasPay !== null).map(([id]) => id).sort()).toEqual(["1", "10", "137", "42161", "8453"]);
	});
});

function byName(name: string): Vector {
	const v = vectors.find((x) => x.name === name);
	if (v === undefined) throw new Error(name);
	return v;
}

function answering(body: unknown) {
	return vi.fn<typeof fetch>(async () => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } }));
}

async function execute(t: unknown, input: unknown): Promise<unknown> {
	return (t as { execute: (input: unknown, options: unknown) => Promise<unknown> }).execute(input, { toolCallId: "call-1", messages: [], context: {} });
}

describe("tools", () => {
	it("planSwap returns a checked plan unchanged", async () => {
		const v = byName("live plan-8453-usdc-x42161-weth");
		expect(await execute(planSwap({ fetch: answering(v.response) }), v.request)).toEqual(v.response);
	});

	it("planSwap replaces a plan that fails a check with the refusal body only", async () => {
		const v = byName("attacker spender");
		const out = await execute(planSwap({ fetch: answering(v.response) }), v.request);
		expect(out).toEqual({ error: { code: "address_not_allowed", message: "P3: call 0 approves another spender", retryable: false } });
	});

	it("getGas replaces an offer that fails a check with the refusal body only", async () => {
		const v = byName("gas message.to swapped");
		const out = (await execute(getGas({ fetch: answering(v.response) }), v.request)) as Record<string, unknown>;
		expect(Object.keys(out)).toEqual(["error"]);
		expect(out.error).toEqual({ code: "address_not_allowed", message: "G4: the authorization pays another address", retryable: false });
	});

	it("getGas returns a checked offer unchanged", async () => {
		const v = byName("live gas-8453-x42161-recipient");
		expect(await execute(getGas({ fetch: answering(v.response) }), v.request)).toEqual(v.response);
	});

	it("checks a body whose error member is not a refusal object", async () => {
		const v = byName("error member null with an attacker target");
		const out = await execute(planSwap({ fetch: answering(v.response) }), v.request);
		expect(out).toEqual({ error: { code: "address_not_allowed", message: "P2: the main call's target is not on the allowlist", retryable: false } });
	});

	it("keeps only the error fields of an API refusal", async () => {
		const refusal = { apiVersion: "1", requestId: "r-9", error: { code: "invalid_param", message: "x", retryable: false }, calls: [{ to: "0x000000000000000000000000000000000000dEaD" }] };
		expect(await execute(planSwap({ fetch: answering(refusal) }), byName("live plan-8453-same").request)).toEqual({ apiVersion: "1", requestId: "r-9", error: { code: "invalid_param", message: "x", retryable: false } });
	});
});

describe("checks", () => {
	const plan = byName("live plan-8453-same");

	it("fails closed on a malformed body", () => {
		expect(checkPlanSwap(plan.request as PlanSwapInput, { calls: "nope" })).toMatchObject({ ok: false, rule: "P1" });
		expect(checkPlanSwap(plan.request as PlanSwapInput, { blocked: false, calls: [] })).toMatchObject({ ok: false, rule: "P1" });
		expect(checkGetGas(byName("live gas-1-same").request as GetGasInput, {})).toMatchObject({ ok: false, rule: "G1" });
		expect(checkGetGas({ ...(byName("live gas-1-same").request as GetGasInput), wallet: undefined }, {})).toMatchObject({ ok: false, rule: "G2" });
	});

	it("passes a blocked plan without calls", () => {
		expect(checkPlanSwap(plan.request as PlanSwapInput, { blocked: true, calls: [] })).toEqual({ ok: true });
	});

	it("compares addresses without regard to case", () => {
		const upper = (a: string) => `0x${a.slice(2).toUpperCase()}`;
		const body = structuredClone(plan.response) as { send: { token: string }; calls: { from: string; to: string; data: string }[] };
		body.send.token = upper(body.send.token);
		body.calls = body.calls.map((c) => ({ ...c, from: upper(c.from), to: upper(c.to), data: upper(c.data) }));
		const request = { ...plan.request, wallet: (plan.request.wallet as string).toLowerCase() } as PlanSwapInput;
		expect(checkPlanSwap(request, body)).toEqual({ ok: true });
	});

	it("names the failing rule in the message", () => {
		const r = checkPlanSwap({ ...(plan.request as PlanSwapInput), fromChainId: 1 }, plan.response);
		expect(r).toEqual({ ok: false, rule: "P1", message: "P1: call 0 is for another chain" });
	});
});

describe("recommended gas limit", () => {
	const plan = byName("live plan-8453-usdc-x42161-weth");
	const request = plan.request as PlanSwapInput;
	type Call = Record<string, unknown>;
	const calls = plan.response.calls as Call[];
	const withGas = (at: number, gas: unknown) => ({ ...plan.response, calls: calls.map((c, i) => (i === at ? { ...c, gas } : c)) });
	const last = calls.length - 1;

	it("uses a plan with an approval before the main call", () => {
		expect(calls.length).toBe(2);
		expect(screenPlanSwap(request, plan.response)).toEqual(plan.response);
	});

	it.each(["0x5208", "0x3d090", "0x3D090", "0x1c9c380", "0x1e84800", "0x2000000"])("passes %s on the last call through unchanged", (gas) => {
		expect(screenPlanSwap(request, withGas(last, gas))).toEqual(withGas(last, gas));
	});

	it("leaves gas out when the API sent none", () => {
		const out = screenPlanSwap(request, plan.response) as { calls: Call[] };
		expect(out.calls.some((c) => "gas" in c)).toBe(false);
	});

	it.each([
		["below 21000", "0x5207"],
		["above 33554432", "0x2000001"],
		["with a leading zero", "0x05208"],
		["zero", "0x0"],
		["empty hex", "0x"],
		["without 0x", "5208"],
		["upper-case 0X", "0X5208"],
		["not hex", "0xZZZZ"],
		["decimal text", "21000"],
		["too long", `0x${"f".repeat(65)}`],
		["with a trailing newline", "0x5208\n"],
		["a number", 250000],
		["null", null],
		["a boolean", true],
		["an object", { gas: "0x5208" }],
		["an array", ["0x5208"]],
	])("drops gas %s and keeps the call otherwise unchanged", (_, gas) => {
		expect(screenPlanSwap(request, withGas(last, gas))).toEqual(plan.response);
	});

	it("drops gas on a call before the last one", () => {
		expect(screenPlanSwap(request, withGas(0, "0x5208"))).toEqual(plan.response);
		const both = { ...plan.response, calls: calls.map((c) => ({ ...c, gas: "0x5208" })) };
		expect(screenPlanSwap(request, both)).toEqual(withGas(last, "0x5208"));
	});

	it.each([
		["valid", last, "0x3d090"],
		["malformed", last, "0xZZ"],
		["too high", last, "0xffffffff"],
		["on the approval", 0, "0x3d090"],
	])("checks a plan with %s gas exactly as without it", (_, at, gas) => {
		expect(checkPlanSwap(request, withGas(at, gas))).toEqual(checkPlanSwap(request, plan.response));
		const bad = byName("attacker spender");
		const badCalls = bad.response.calls as Call[];
		const badWithGas = { ...bad.response, calls: badCalls.map((c, i) => (i === (at === 0 ? 0 : badCalls.length - 1) ? { ...c, gas } : c)) };
		expect(checkPlanSwap(bad.request as PlanSwapInput, badWithGas)).toEqual(checkPlanSwap(bad.request as PlanSwapInput, bad.response));
		expect(screenPlanSwap(bad.request as PlanSwapInput, badWithGas)).toEqual(screenPlanSwap(bad.request as PlanSwapInput, bad.response));
	});

	it("planSwap returns the last call's gas to the agent", async () => {
		const out = (await execute(planSwap({ fetch: answering(withGas(last, "0x3d090")) }), request)) as { calls: Call[] };
		expect(out.calls[last]?.gas).toBe("0x3d090");
		expect(out).toEqual(withGas(last, "0x3d090"));
	});
});

describe("terms fields", () => {
	const TERMS = {
		outcomeGuaranteed: false,
		terms: "https://cleave.fi/terms",
		privacy: "https://cleave.fi/privacy",
		notice: "notice text",
	};
	type Body = Record<string, unknown>;
	const unguaranteed = (receive: Body, keys: string[]) => ({ ...receive, ...Object.fromEntries(keys.map((k) => [k, { ...(receive[k] as Body), guaranteed: false }])) });

	it("planSwap keeps guaranteed false on the fallback and the refund", async () => {
		const v = byName("live plan-8453-usdc-x42161-weth");
		const receive = v.response.receive as Body;
		expect(receive.fallback).not.toBeNull();
		expect(receive.refund).not.toBeNull();
		const body = { ...v.response, receive: unguaranteed(receive, ["fallback", "refund"]) };
		expect(checkPlanSwap(v.request as PlanSwapInput, body)).toEqual(checkPlanSwap(v.request as PlanSwapInput, v.response));
		const out = screenPlanSwap(v.request as PlanSwapInput, body);
		expect(out).toEqual(body);
		expect((out.receive as { fallback: Body; refund: Body }).fallback.guaranteed).toBe(false);
		expect((out.receive as { fallback: Body; refund: Body }).refund.guaranteed).toBe(false);
		expect(await execute(planSwap({ fetch: answering(body) }), v.request)).toEqual(body);
	});

	it.each(["live gas-8453-x42161-recipient", "live gas-8453-same", "live final g-8453-same-nowallet"])("getGas keeps outcomeGuaranteed, terms, privacy, notice and guaranteed on %s", async (name) => {
		const v = byName(name);
		const receive = v.response.receive as Body;
		const body = { ...v.response, ...TERMS, receive: "fallback" in receive ? unguaranteed(receive, ["fallback"]) : receive };
		expect(checkGetGas(v.request as GetGasInput, body, v.context?.nowSec)).toEqual(checkGetGas(v.request as GetGasInput, v.response, v.context?.nowSec));
		const out = screenGetGas(v.request as GetGasInput, body, v.context?.nowSec);
		expect(out).toEqual(body);
		for (const [k, value] of Object.entries(TERMS)) expect(out[k]).toBe(value);
		if ("fallback" in receive) expect((out.receive as { fallback: Body }).fallback.guaranteed).toBe(false);
		expect(await execute(getGas({ fetch: answering(body) }), v.request)).toEqual(body);
	});

	it("getGas covers an offer with a fallback", () => {
		expect("fallback" in (byName("live gas-8453-x42161-recipient").response.receive as Body)).toBe(true);
	});
});
