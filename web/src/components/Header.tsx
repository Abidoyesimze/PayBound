"use client";

import { ConnectButton } from "@rainbow-me/rainbowkit";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useAccount } from "wagmi";
import { networks, repoUrl } from "@/lib/env";
import { GitHubIcon } from "./Icons";
import { useNetwork } from "@/lib/network";

const links = [
  { href: "/agent", label: "Agent" },
  { href: "/activity", label: "Activity" },
  { href: "/pay/new", label: "Pay links" },
  { href: "/budget", label: "Budgets" },
];

export function Header() {
  const pathname = usePathname();
  const { isConnected, chainId } = useAccount();
  const { net, select, switchingTo, switchError } = useNetwork();
  const wrongNetwork = isConnected && chainId !== net.chain.id && !switchingTo;

  return (
    <>
      <header className="topbar">
        <div className="shell">
          <Link href="/" className="brand">
            <span className="brand-mark" aria-hidden="true" />
            PayBound
          </Link>
          <nav className="nav" aria-label="Main">
            {links.map((l) => {
              const active = pathname.startsWith(l.href) || (l.href === "/pay/new" && pathname.startsWith("/pay/"));
              return (
                <Link key={l.href} href={l.href} aria-current={active ? "page" : undefined}>
                  {l.label}
                </Link>
              );
            })}
          </nav>
          <div className="topbar-end">
            {networks.length > 1 ? (
              <div className="net-switch" role="radiogroup" aria-label="Network">
                {networks.map((n) => (
                  <button
                    key={n.key}
                    type="button"
                    role="radio"
                    aria-checked={n.key === net.key}
                    disabled={Boolean(switchingTo)}
                    title={`${n.chain.name} · chain ${n.chain.id}`}
                    onClick={() => select(n.key)}
                  >
                    <span className={`net-dot ${n.key}`} aria-hidden="true" />
                    {n.label}
                  </button>
                ))}
              </div>
            ) : (
              <span className="net-badge">{net.chain.name}</span>
            )}
            <a className="icon-link" href={repoUrl} target="_blank" rel="noreferrer" aria-label="Source code on GitHub">
              <GitHubIcon size={18} />
            </a>
            <ConnectButton chainStatus="icon" showBalance={false} accountStatus="address" />
          </div>
        </div>
      </header>
      {switchingTo && (
        <div className="banner info" role="status">
          <div className="shell">
            <span>
              Confirm the switch to <strong>{switchingTo.chain.name}</strong> in your wallet.
            </span>
          </div>
        </div>
      )}
      {switchError && !switchingTo && (
        <div className="banner" role="alert">
          <div className="shell">
            <span>{switchError}</span>
          </div>
        </div>
      )}
      {wrongNetwork && (
        <div className="banner" role="alert">
          <div className="shell">
            <span>
              Your wallet is on another network. PayBound runs on <strong>{net.chain.name}</strong>.
            </span>
            <button type="button" className="btn secondary" onClick={() => select(net.key)}>
              Switch network
            </button>
          </div>
        </div>
      )}
    </>
  );
}

export function Footer() {
  return (
    <footer className="footer">
      <div className="shell">
        <span>PayBound · tUSD8 on QDay Aevum testnet · Based on Aevum Starter Kit (MIT, PQA Labs)</span>
        <nav aria-label="Footer">
          <Link href="/setup">Network setup</Link>
          <a href={repoUrl} target="_blank" rel="noreferrer">
            Source
          </a>
        </nav>
      </div>
    </footer>
  );
}
