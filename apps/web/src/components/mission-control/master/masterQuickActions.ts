export interface MasterDiffFile {
  readonly path: string;
  readonly status: string;
  readonly patch: string;
}

export interface MasterDiffSnapshot {
  readonly patch: string;
  readonly files: readonly MasterDiffFile[];
}

export interface ReviewThreadSection {
  readonly threadId: string;
  readonly branch: string | null;
  readonly files: readonly string[] | null;
  readonly error: string | null;
}

export interface SyncThreadSection {
  readonly threadId: string;
  readonly title: string;
  readonly status: string;
  readonly branch: string | null;
  readonly error: string | null;
}

export function errorText(error: unknown): string {
  if (error instanceof Error && error.message !== "") return error.message;
  if (typeof error === "string" && error !== "") return error;
  // oxlint-disable-next-line t3code/no-untranslated-copy -- fallback text inside an agent prompt
  return "Unknown error";
}

export function captureCall<T>(
  run: () => T | Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> {
  try {
    return Promise.resolve(run()).then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
  } catch (error) {
    return Promise.resolve({ ok: false as const, error });
  }
}

export function formatReviewSelectedDiffsPrompt(sections: readonly ReviewThreadSection[]): string {
  const body = sections.map((section) => {
    const branch = section.branch ?? "";
    if (section.error !== null) {
      // oxlint-disable-next-line t3code/no-untranslated-copy -- deterministic prompt sent to the master agent
      return `Thread ${section.threadId}\nBranch: ${branch}\nDiff failed: ${section.error}`;
    }
    const files = (section.files ?? []).join("\n");
    // oxlint-disable-next-line t3code/no-untranslated-copy -- deterministic prompt sent to the master agent
    return `Thread ${section.threadId}\nBranch: ${branch}\nFiles:\n${files}`;
  });
  return [
    "Review the selected diffs and message targeted review feedback back to any subagent that needs fixes.",
    ...body,
  ].join("\n\n");
}

export function overlappingDiffPaths(
  diffs: readonly { threadId: string; paths: readonly string[] }[],
): string[] {
  const owners = new Map<string, Set<string>>();
  for (const diff of diffs) {
    for (const path of new Set(diff.paths)) {
      const threads = owners.get(path);
      if (threads) threads.add(diff.threadId);
      else owners.set(path, new Set([diff.threadId]));
    }
  }
  const paths: string[] = [];
  for (const [path, threads] of owners) {
    if (threads.size > 1) paths.push(path);
  }
  paths.sort();
  return paths;
}

export function formatSyncSelectedPrompt(input: {
  readonly threads: readonly SyncThreadSection[];
  readonly overlappingPaths: readonly string[];
  readonly listError: string | null;
}): string {
  const threads = input.threads.map((thread) => {
    const lines = [
      `Thread ${thread.threadId}`,
      `Title: ${thread.title}`,
      `Status: ${thread.status}`,
      `Branch: ${thread.branch ?? ""}`,
    ];
    if (thread.error !== null) lines.push(`Diff failed: ${thread.error}`);
    return lines.join("\n");
  });
  const overlap =
    input.overlappingPaths.length === 0 ? "none" : [...input.overlappingPaths].sort().join("\n");
  const parts = ["Sync and coordinate the selected threads."];
  if (input.listError !== null) parts.push(`Live thread list failed: ${input.listError}`);
  parts.push(...threads, `Overlapping paths:\n${overlap}`);
  return parts.join("\n\n");
}
