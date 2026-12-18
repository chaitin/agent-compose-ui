import { Code, ConnectError } from '@connectrpc/connect';
import type { RunLogEntry, RunStatus } from '../gen/agentcompose/v2/agentcompose_pb.js';
import { runClient } from './client';

export type RunLogEntriesChunk = {
  entries: RunLogEntry[];
  /** Highest seq seen so far; pass it back as startSeq to resume. */
  lastSeq: bigint;
  final: boolean;
  runStatus: RunStatus;
};

export type FollowRunLogEntriesResult =
  /** The daemon served the structured log; every entry went through onChunk. */
  | { kind: 'structured'; lastSeq: bigint }
  /**
   * There is no structured log for this run: either it predates run logs
   * (legacy_format) or an older daemon ignored the structured flag and sent
   * text. The caller falls back to ListRunEvents.
   */
  | { kind: 'legacy' };

/**
 * Reads a run's structured log through FollowRunLogs(structured). With follow,
 * the stream stays open until the run ends; startSeq resumes after an entry
 * already read.
 */
export async function followRunLogEntries(
  runId: string,
  projectId: string,
  onChunk: (chunk: RunLogEntriesChunk) => void,
  options: { follow?: boolean; startSeq?: bigint; signal?: AbortSignal } = {},
): Promise<FollowRunLogEntriesResult> {
  let lastSeq = options.startSeq ?? 0n;
  for await (const chunk of runClient.followRunLogs(
    { runId, projectId, structured: true, startSeq: lastSeq, follow: options.follow ?? false },
    { signal: options.signal },
  )) {
    // A daemon that predates structured logs ignores the flag and answers with
    // the text view; a structured answer never carries text.
    if (chunk.legacyFormat || chunk.data) return { kind: 'legacy' };
    for (const entry of chunk.entries) if (entry.seq > lastSeq) lastSeq = entry.seq;
    onChunk({ entries: chunk.entries, lastSeq, final: chunk.isFinal, runStatus: chunk.runStatus });
  }
  return { kind: 'structured', lastSeq };
}

export function isUnimplemented(cause: unknown): boolean {
  return ConnectError.from(cause).code === Code.Unimplemented;
}
