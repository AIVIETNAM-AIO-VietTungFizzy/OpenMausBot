// The approved-site list, edited only here, by the person.
type State = { approved: string[] };
type Outcome = { ok: boolean; error?: string };

const list = document.getElementById("list")!;
const message = document.getElementById("message")!;
const input = document.getElementById("origin") as HTMLInputElement;
const ask = <T>(body: Record<string, unknown>) => chrome.runtime.sendMessage(body) as Promise<T>;

async function render(): Promise<void> {
  const { approved } = await ask<State>({ kind: "state" });
  list.replaceChildren(...approved.map((origin) => {
    const remove = document.createElement("button");
    remove.textContent = "Remove";
    remove.onclick = async () => { await ask({ kind: "unapprove", origin }); await render(); };
    const item = document.createElement("li");
    item.append(`${origin} `, remove);
    return item;
  }));
  if (!approved.length) list.append(Object.assign(document.createElement("li"), { className: "muted", textContent: "No site is approved yet." }));
}

document.getElementById("add")!.addEventListener("submit", (event) => {
  event.preventDefault();
  void ask<Outcome>({ kind: "approve", origin: input.value }).then(async (outcome) => {
    message.textContent = outcome.ok ? "" : outcome.error ?? "That site cannot be approved.";
    if (outcome.ok) input.value = "";
    await render();
  });
});

void render();

export {};
