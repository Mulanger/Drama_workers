export interface EscalationAlert {
  jobId: string;
  attempts: number;
  lastError: string;
  at: string;
}

export async function sendEscalationAlert(opts: {
  webhookUrl: string | null;
  alert: EscalationAlert;
  fetchImpl: typeof fetch;
}): Promise<{ delivered: boolean }> {
  if (!opts.webhookUrl) return { delivered: false };
  const response = await opts.fetchImpl(opts.webhookUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(opts.alert),
  });
  return { delivered: response.ok };
}
