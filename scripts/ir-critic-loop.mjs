#!/usr/bin/env node
/**
 * JLCEDA Pro Critic Loop Driver (`ir-critic-loop`)
 * Wires `createCriticLoopGuard({ maxIterations: 3, haltOnCycle: true })` with `auditSnapshot`
 * to track iterative repair rounds, detect fix-oscillation cycles, and escalate after <= 3 rounds.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCriticLoopGuard } from './ir-core.mjs';
import { collectLiveSnapshot, parseCliArgs, readJsonFile } from './lib/cli.mjs';
import { auditSnapshot } from './sch-electrical-audit.mjs';

export function evaluateCriticRound({ snapshot, ir = null, state = null, gate = {} }) {
  const maxIter = Math.min(Math.max(1, Number(ir?.criticPolicy?.maxIterations || 3)), 3);
  const haltOnCycle = ir?.criticPolicy?.haltOnCycle !== false;

  const priorRounds = Array.isArray(state?.rounds) ? state.rounds : [];
  const guard = createCriticLoopGuard({ maxIterations: maxIter, haltOnCycle });
  for (const r of priorRounds) {
    guard.step(r.actionableFindings || []);
  }

  const report = auditSnapshot(snapshot, { ...gate, ir });
  const actionableFindings = report.findings
    .filter((f) => f.severity === 'ERROR' || f.severity === 'WARN')
    .map((f) => ({ code: f.code, severity: f.severity, target: f.target, fix: f.fix }));

  const decision = guard.step(actionableFindings);
  const nextState = {
    maxIterations: maxIter,
    haltOnCycle,
    rounds: [
      ...priorRounds,
      {
        round: priorRounds.length + 1,
        score: report.score,
        counts: report.counts,
        decision: decision.status,
        actionableFindings,
      },
    ],
  };

  return { report, decision, state: nextState };
}

function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const ir = opts.ir ? readJsonFile(opts.ir) : null;
  const state = opts.state && fs.existsSync(opts.state) ? readJsonFile(opts.state) : null;
  const snapshot = opts.snapshot ? readJsonFile(opts.snapshot) : collectLiveSnapshot(opts).snapshot;

  const result = evaluateCriticRound({
    snapshot,
    ir,
    state,
    gate: {
      strict: Boolean(opts.strict),
      minScore: opts['min-score'] !== undefined ? Number(opts['min-score']) : null,
    },
  });

  if (opts.state) {
    fs.writeFileSync(opts.state, JSON.stringify(result.state, null, 2), 'utf8');
  }

  console.log(
    JSON.stringify(
      {
        ok: result.decision.status === 'converged',
        round: result.state.rounds.length,
        decision: result.decision,
        score: result.report.score,
        counts: result.report.counts,
        actionableCount: result.state.rounds.at(-1).actionableFindings.length,
      },
      null,
      2,
    ),
  );

  if (result.decision.status === 'oscillation_cycle_detected' || result.decision.status === 'max_iterations_exceeded') {
    process.exitCode = 2;
  }
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  try {
    main();
  } catch (err) {
    console.error(`CRITIC_LOOP_ERROR: ${err.message}`);
    process.exit(1);
  }
}
