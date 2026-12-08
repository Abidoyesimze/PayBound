"use client";

import { MAX_LOG_RANGE } from "@aevum-kit/aevum";
import { payBoundAbi } from "@paybound/core";
import { useQuery } from "@tanstack/react-query";
import { useRef } from "react";
import { formatUnits, parseEventLogs, type Address, type Hex, type PublicClient } from "viem";
import { usePublicClient } from "wagmi";
import { useNetwork } from "./network";

export const TOKEN_DECIMALS = 6;
export const fmt = (amount: bigint, decimals = TOKEN_DECIMALS) =>
  Number(formatUnits(amount, decimals)).toLocaleString("en-US", { maximumFractionDigits: 6 });

export function short(value: string, head = 6, tail = 4): string {
  return value.length > head + tail + 1 ? `${value.slice(0, head)}…${value.slice(-tail)}` : value;
}

/** Mirrors PayBound.InvoiceStatus. */
export const INVOICE_STATUS = ["None", "Open", "Paid", "Cancelled"] as const;

const EVENTS = ["InvoiceCreated", "InvoicePaid", "AgentPaid", "AgentRated", "MandateOpened"] as const;

export type PayBoundLog = ReturnType<typeof parseEventLogs<typeof payBoundAbi, true, (typeof EVENTS)[number]>>[number];

export interface Activity {
  logs: PayBoundLog[];
  head: bigint;
  /** Block timestamps for the blocks that hold logs. */
  times: Map<bigint, number>;
}

/**
 * Every PayBound event since deployment, polled every few seconds. The first load reads in
 * 1,000-block chunks (Aevum's eth_getLogs limit); later polls only read the new blocks.
 */
export function usePayBoundActivity() {
  const { net } = useNetwork();
  const client = usePublicClient({ chainId: net.chain.id }) as PublicClient | undefined;
  const address = net.deployment?.payBound;
  const cache = useRef<{ key: string; next: bigint; logs: PayBoundLog[]; times: Map<bigint, number> } | null>(null);

  return useQuery({
    queryKey: ["paybound-activity", net.chain.id, address],
    enabled: Boolean(client && address),
    refetchInterval: 6_000,
    queryFn: async (): Promise<Activity> => {
      const key = `${net.chain.id}:${address}`;
      if (cache.current?.key !== key) {
        cache.current = { key, next: net.deployBlock ?? 0n, logs: [], times: new Map() };
      }
      const c = cache.current;
      const head = await client!.getBlockNumber();
      for (let start = c.next; start <= head; start += MAX_LOG_RANGE) {
        const stop = start + MAX_LOG_RANGE - 1n > head ? head : start + MAX_LOG_RANGE - 1n;
        const raw = await client!.getLogs({ address, fromBlock: start, toBlock: stop });
        const parsed = parseEventLogs({ abi: payBoundAbi, logs: raw, eventName: [...EVENTS] }) as PayBoundLog[];
        c.logs.push(...parsed);
        c.next = stop + 1n;
      }
      const missing = [...new Set(c.logs.map((l) => l.blockNumber))].filter((b) => !c.times.has(b));
      await Promise.all(
        missing.map(async (b) => c.times.set(b, Number((await client!.getBlock({ blockNumber: b })).timestamp))),
      );
      return { logs: [...c.logs], head, times: c.times };
    },
  });
}

export function timeAgo(seconds: number | undefined): string {
  if (!seconds) return "";
  const diff = Math.max(0, Math.floor(Date.now() / 1000) - seconds);
  if (diff < 60) return `${diff}s ago`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / 86400)}d ago`;
}

/** Decodes the text/plain data: URI a pay link's invoice document is published as; anything else returns null. */
export function decodeDataUri(uri: string): string | null {
  const m = /^data:text\/plain;base64,(.+)$/.exec(uri);
  if (!m) return null;
  try {
    return new TextDecoder().decode(Uint8Array.from(atob(m[1]), (c) => c.charCodeAt(0)));
  } catch {
    return null;
  }
}

/** Reads a base64 data: URI registration file (ERC-8004) into JSON; anything else returns null. */
export function decodeRegistration(uri: string | undefined): Record<string, unknown> | null {
  if (!uri?.startsWith("data:application/json;base64,")) return null;
  try {
    return JSON.parse(atob(uri.slice("data:application/json;base64,".length)));
  } catch {
    return null;
  }
}

export type { Address, Hex };
