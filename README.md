<h1 align="center">Hopper</h1>

<p align="center"><strong>Delegate a Linear issue, get a GitHub pull request.</strong></p>

<p align="center">
  <a href="https://nodejs.org"><img alt="Node.js 24" src="https://img.shields.io/badge/Node.js-24-5FA04E?logo=nodedotjs&logoColor=white"></a>
  <a href="https://www.typescriptlang.org"><img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white"></a>
  <a href="https://workers.cloudflare.com"><img alt="Cloudflare Workers" src="https://img.shields.io/badge/Cloudflare-Workers-F38020?logo=cloudflare&logoColor=white"></a>
  <a href="https://docs.github.com/actions"><img alt="GitHub Actions" src="https://img.shields.io/badge/GitHub-Actions-2088FF?logo=githubactions&logoColor=white"></a>
  <a href="https://linear.app"><img alt="Linear" src="https://img.shields.io/badge/Linear-agent-5E6AD2?logo=linear&logoColor=white"></a>
  <a href="https://claude.com/claude-code"><img alt="Claude Code" src="https://img.shields.io/badge/Claude-Code-D97757?logo=claude&logoColor=white"></a>
</p>

<p align="center">
  <a href="#how-it-works">How it works</a> •
  <a href="#what-you-need">What you need</a> •
  <a href="#get-started">Get started</a> •
  <a href="#documentation">Documentation</a>
</p>

Hopper is a software **Factory** you run yourself. Delegate a Linear Ticket or Spec to its **Foreman** (named **Hopper** by default) and it comes back as a pull request. Claude Code **Stations** do the work in a sandbox on a GitHub Actions runner, while the Foreman coordinates the **Line** and reports progress, questions and the result in the Linear **Session**.

> [!NOTE]
> Each person runs their own Factory, with their own GitHub, Cloudflare, Linear and Claude accounts. Nothing is shared or hosted for you.

## How it works

```mermaid
flowchart LR
    A["Linear<br/>delegate an Order to Hopper"] -->|webhook| B["Worker<br/>(Cloudflare)"]
    B -->|repository_dispatch<br/>factory-run| C["Your repository<br/>factory.yml → run.yml"]
    C --> D{"Foreman<br/>selects a Line"}
    D -->|Ticket| E["ship-ticket"]
    D -->|Spec| F["ship-spec"]
    E --> G["Pull request<br/>→ In Review"]
    F --> G
```

The Factory takes an **Order** that is:

- labelled `repo:owner/name`,
- in **Todo**, **Backlog** or **Triage**,
- delegated to `Hopper`.

The Foreman then routes it onto a Production Line:

| Line | Order | Stations | Delivers |
| --- | --- | --- | --- |
| `ship-ticket` | A single Ticket | `work` → `review` → `pr` | One pull request, Ticket moves to In Review |
| `ship-spec` | A Spec (parent issue with open sub-issues) | Waves of `plan` → parallel `triage` + `implement` → `merge` | One pull request for the whole Spec |

A Ticket gets one **working session**: a single Claude Code session that reads your words ("triage this", "implement this", "what are the trade-offs?"), then the Ticket's state, and then picks a **mode**: just do it, build and flag, or think together. It asks only the decisions that are yours, in one round with its pick for each, and stays alive for 15 minutes (`linger-minutes`) so a reply reaches the same session; a later reply starts a new Run from the Ticket's *Decisions* comment. The Session shows a **job card** (a headline, the session's own steps, the decisions) instead of a log of stations. A reviewer then reads the change, fixes go back to the same session, and the Ticket's pull request is opened.

In a Spec, each Ticket still goes through `triage` first. It pauses at a **Decision Gate** with a design proposal when the change is non-trivial or the Ticket asks to see the design first, and is skipped when the latest triage comment is an Agent Brief. Reply in the Session to approve or ask for changes, and the next **Run** picks up from there.

Each Station runs Claude Code in a sandbox with one prompt and a typed result. Only the Foreman writes to Linear.

> [!IMPORTANT]
> Ticket text is treated as untrusted. The sandbox receives the repository and the Claude token only, prompts are passed inline, and logs carry fixed step names rather than anything from a Ticket. See the invariants in [CLAUDE.md](CLAUDE.md).

## What you need

- A **GitHub** account, with a GitHub App you create (the worker's key to start Runs)
- A **Cloudflare** account to host the worker (the free plan is enough)
- A **Linear** workspace, with an app you create (named `Hopper` by default)
- **Claude Code** on a Pro or Max plan, for the agent's token
- **Node** and the **GitHub CLI** on your computer, once, for setup

## Get started

Follow [docs/setup.md](docs/setup.md). It takes about half an hour and links straight to the pages that create the apps.

> [!TIP]
> Once set up, create a Ticket labelled `repo:owner/name`, delegate it to Hopper, and follow the Run from the Session or your repository's Actions tab.

## Documentation

| Document | What's in it |
| --- | --- |
| [GLOSSARY.md](GLOSSARY.md) | Domain vocabulary: Factory, Foreman, Order, Line, Station, Run, Session, Working session, Job card, Ledger, Mode, Linger, Gate |
| [ARCHITECTURE.md](ARCHITECTURE.md) | Execution flow, module boundaries, locks and `run-state.json` |
| [docs/setup.md](docs/setup.md) | GitHub App, worker, Linear app and target repository setup |
| [docs/verify-first.md](docs/verify-first.md) | What is proven on real services, what is untested, and known issues |
| [CLAUDE.md](CLAUDE.md) | Development commands and the invariants that hold the trust model together |
