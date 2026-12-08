"use client";

import { erc20Abi } from "@aevum-kit/aevum";
import { useReadContracts } from "wagmi";
import { useNetwork } from "@/lib/network";

/** The payment token PayBound was deployed with (tUSD8 on Aevum, MockUSD8 on a local chain). */
export function useToken() {
  const { net } = useNetwork();
  const address = net.deployment?.tUSD8;
  const meta = useReadContracts({
    contracts: address
      ? [
          { address, abi: erc20Abi, functionName: "decimals", chainId: net.chain.id },
          { address, abi: erc20Abi, functionName: "symbol", chainId: net.chain.id },
        ]
      : [],
    query: { enabled: Boolean(address) },
  });
  const decimals = (meta.data?.[0]?.result as number | undefined) ?? 6;
  const symbol = (meta.data?.[1]?.result as string | undefined) ?? "tUSD8";
  return { address, decimals, symbol, isLoading: meta.isLoading };
}
