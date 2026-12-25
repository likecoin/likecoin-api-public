// Logs how a tool's work ended, with counts only.
// Never log a manuscript or error messages: a JSON SyntaxError quotes the model reply.
export async function withToolOutcomeLog<T>(
  input: { event: string; wallet: string; model: string; [count: string]: unknown },
  work: () => Promise<T>,
  countsOf: (result: T) => Record<string, number>,
): Promise<T> {
  const startTime = Date.now();
  const logOutcome = (outcome: Record<string, unknown>) => {
    // eslint-disable-next-line no-console
    console.log(JSON.stringify({ ...input, durationMs: Date.now() - startTime, ...outcome }));
  };
  try {
    const result = await work();
    logOutcome({ status: 200, ...countsOf(result) });
    return result;
  } catch (err) {
    const { status = 500, name, cause } = err as {
      status?: number; name?: string; cause?: Error;
    };
    logOutcome({ status, error: name, cause: cause?.name });
    throw err;
  }
}

export default withToolOutcomeLog;
