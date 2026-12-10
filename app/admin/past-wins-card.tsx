import { SubmitButton } from "@/app/button";
import { SUMMARIES_PER_PRESS } from "@/lib/past-wins";

export type SummaryResult = {
  state: "idle" | "done" | "refused" | "failed";
  stored: number;
  failed: number;
};

const STATES = ["done", "refused", "failed"] as const;

const count = (value: string | string[] | undefined) => {
  const number = Number(Array.isArray(value) ? value[0] : value);
  return Number.isSafeInteger(number) && number >= 0 ? number : 0;
};

// What the last press reported, read from the page's query. Anything unrecognised is idle.
export function summaryResult(params: {
  [key: string]: string | string[] | undefined;
}): SummaryResult {
  const state = STATES.find((known) => known === params.summaries) ?? "idle";
  return { state, stored: count(params.stored), failed: count(params.failed) };
}

export function PastWinsCard({
  action,
  result,
}: {
  action: (formData: FormData) => void | Promise<void>;
  result: SummaryResult;
}) {
  return (
    <section className="card">
      <header>
        <h3>Past wins</h3>
        <span>Up to {SUMMARIES_PER_PRESS} players per press</span>
      </header>
      <form action={action} data-testid="admin-summarise-form">
        <p>
          Groups each player&rsquo;s similar wins in a monitor version into one shared strategy and
          how each win differed. The rankings page shows the stored summaries. A press asks the
          investigator&rsquo;s model once per player whose wins changed.
        </p>
        <SubmitButton type="submit" busyLabel="Summarising…" data-testid="admin-summarise">
          Summarise past wins
        </SubmitButton>
      </form>
      <p role="status" data-testid="admin-summarise-result" data-state={result.state}>
        {result.state === "idle" && "Nothing requested yet."}
        {result.state === "failed" &&
          "The request failed. Nothing was reported; see the server log."}
        {(result.state === "done" || result.state === "refused") &&
          `Summarised ${result.stored}. ${result.failed} failed.${
            result.state === "refused"
              ? " Some were refused: the daily spend cap was reached or the request could not start."
              : ""
          }`}
      </p>
    </section>
  );
}
