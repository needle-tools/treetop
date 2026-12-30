<script lang="ts">
  import { onMount } from "svelte";
  import { apiUrl } from "./api";
  import { createReminderAlerts } from "./reminder-alerts";
  import type { AddToastOpts } from "./toast-manager";
  import type { Reminder } from "../../daemon/src/reminders";

  export let revision = 0;
  export let addToast: (options: AddToastOpts) => number;
  export let dismissToast: (id: number) => void;
  export let focusReminder: (reminder: Reminder) => Promise<void>;
  let selected: Reminder | null = null;
  let detailsDialog: HTMLDialogElement;
  let mounted = false;
  let requestSequence = 0;
  let error = "";
  const alerts = createReminderAlerts({
    showToast: options => addToast(options), dismissToast: id => dismissToast(id),
    dismissReminder: id => change(id, "dismiss"), openReminder: showDetails,
    snoozeReminder: (id, hours) => change(id, "snooze", hours),
    onError: reportError,
  });
  function reportError(reason: unknown) {
    error = reason instanceof Error ? reason.message : String(reason);
    addToast({ kind: "error", message: error });
  }
  function showDetails(reminder: Reminder): void {
    selected = reminder;
    // close() hides the dialog synchronously but dispatches close later.
    // Reuse the mounted node if the reminder is reopened in that interval.
    if (detailsDialog?.isConnected && !detailsDialog.open) detailsDialog.showModal();
    void focusReminder(reminder).catch(reportError);
  }
  function openDialog(node: HTMLDialogElement) {
    node.showModal();
    return { destroy: () => node.close() };
  }
  function goToTarget(reminder: Reminder): void {
    detailsDialog.close();
    void focusReminder(reminder).catch(reportError);
  }
  export async function refresh(): Promise<void> {
    const sequence = ++requestSequence;
    try {
      const response = await fetch(apiUrl("/api/reminders"));
      if (!response.ok) throw new Error("Unable to load reminders");
      const items: Reminder[] = await response.json();
      if (sequence !== requestSequence || !mounted) return;
      error = "";
      alerts.sync(items);
    } catch (reason) {
      if (mounted && sequence === requestSequence) error = reason instanceof Error ? reason.message : String(reason);
    }
  }
  async function change(id: string, action: "dismiss" | "cancel" | "snooze", hours = 2): Promise<void> {
    const response = await fetch(apiUrl(`/api/reminders/${encodeURIComponent(id)}/${action}`), { method: "POST", headers: { "Content-Type": "application/json" }, body: action === "snooze" ? JSON.stringify({ hours }) : undefined });
    if (!response.ok) {
      const body = await response.json();
      throw new Error(body.error ?? "Unable to update reminder");
    }
    // Persistence is complete. Do not keep the action pending on another GET.
    void refresh();
  }
  export function view(reminder: Reminder): void {
    showDetails(reminder);
    if (reminder.status === "due") void change(reminder.id, "dismiss").catch(reportError);
  }
  $: if (mounted) { revision; void refresh(); }
  onMount(() => {
    mounted = true;
    const timer = setInterval(() => void refresh(), 30000);
    return () => { mounted = false; clearInterval(timer); };
  });
</script>

{#if selected}
  <dialog bind:this={detailsDialog} use:openDialog class="settings-dialog" aria-labelledby="reminder-heading" on:close={(event) => {
    if (!event.currentTarget.open) selected = null;
  }}>
    <div class="settings-head"><h2 id="reminder-heading">{selected.title}</h2><button class="settings-close" on:click={() => detailsDialog.close()} aria-label="Close reminder details">×</button></div>
    <div class="settings-body">
    <p class="settings-empty reminder-content">{selected.message}</p>
    {#if error}<p class="settings-empty" role="alert">{error}</p>{/if}
    {#if selected.details}<div class="settings-empty reminder-content">{selected.details}</div>{/if}
    <p class="muted small">Scheduled for {new Date(selected.dueAt).toLocaleString()}</p>
    <footer>
      {#if selected.repoId || selected.sessionSource}<button on:click={() => selected && goToTarget(selected)}>Go to {selected.sessionSource ? "session" : "project"}</button>{/if}
      <button on:click={() => detailsDialog.close()}>Close</button>
    </footer>
    </div>
  </dialog>
{/if}

<style>
  h2 { flex: 1; min-width: 0; overflow-wrap: anywhere; }
  footer { display: flex; justify-content: flex-end; flex-wrap: wrap; gap: 8px; margin-top: 20px; }
  p, .reminder-content { white-space: pre-wrap; overflow-wrap: anywhere; }
</style>
