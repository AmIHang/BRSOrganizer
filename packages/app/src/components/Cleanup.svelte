<script lang="ts">
  import { api } from '../lib/api';
  import type { Leftover } from '../lib/types';

  let { onclose }: { onclose: () => void } = $props();

  let items = $state<Leftover[] | null>(null);
  let selected = $state(new Set<string>());
  let errors = $state<Record<string, string>>({});
  let busy = $state(true);
  let message = $state<string | null>(null);

  // The daemon sorts by customer.
  const groups = $derived(
    [...new Set((items ?? []).map((l) => l.customer))].map(
      (c) => [c, items!.filter((l) => l.customer === c)] as const,
    ),
  );
  const label = (l: Leftover) =>
    l.kind === 'pool'
      ? `App-Pool ${l.pool} (Ordner fehlt)`
      : l.kind === 'pr'
        ? `${l.path}${l.pool ? ` + App-Pool ${l.pool}` : ''}`
        : `${l.path} (Agent)`;

  async function scan() {
    busy = true;
    try {
      items = await api.pr.leftovers();
      selected = new Set(items.filter((l) => !l.note).map((l) => l.id));
      message = items.length ? null : 'Nichts aufzuräumen.';
    } catch (e) {
      message = e instanceof Error ? e.message : String(e);
    }
    busy = false;
  }

  function toggle(id: string) {
    const next = new Set(selected);
    if (!next.delete(id)) next.add(id);
    selected = next;
  }

  async function remove() {
    busy = true;
    message = 'Lösche … (App-Pools brauchen Adminrechte, ggf. UAC bestätigen)';
    try {
      const results = await api.pr.removeLeftovers([...selected]);
      const failed = Object.fromEntries(
        results.filter((r) => r.error).map((r) => [r.id, r.error!]),
      );
      // What failed is found again and stays listed with its error, ready for another try.
      await scan();
      errors = failed;
      const n = Object.keys(failed).length;
      message = `${results.length - n} gelöscht${n ? `, ${n} fehlgeschlagen` : ''}.`;
    } catch (e) {
      message = e instanceof Error ? e.message : String(e);
      busy = false;
    }
  }

  void scan();
</script>

<div class="confirm">
  <p class="hint">
    PR-Klone, Agent-Ordner und App-Pools, zu denen kein offener Eintrag mehr gehört. Abgehakte bleiben
    erhalten.
  </p>
  {#if items === null && busy}
    <p class="hint muted">Suche …</p>
  {/if}
  {#each groups as [customer, list] (customer)}
    <div class="group">
      <strong>{customer}</strong>
      {#each list as l (l.id)}
        <label class="check">
          <input
            type="checkbox"
            checked={selected.has(l.id)}
            disabled={busy}
            onchange={() => toggle(l.id)}
          />
          <span>
            {label(l)}
            {#if l.note}<span class="muted"> – {l.note}</span>{/if}
            {#if errors[l.id]}<span class="error"> – {errors[l.id]}</span>{/if}
          </span>
        </label>
      {/each}
    </div>
  {/each}
  {#if message}<p class="hint">{message}</p>{/if}
  <div class="inline">
    <button type="button" onclick={onclose}>Schließen</button>
    {#if items?.length}
      <button
        type="button"
        class="danger"
        disabled={busy || !selected.size}
        onclick={() => void remove()}>{selected.size} löschen</button
      >
    {/if}
  </div>
</div>

<style>
  .confirm {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 8px;
    border: 1px solid var(--border);
    border-radius: 6px;
  }
  .group {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .check {
    display: flex;
    gap: 8px;
    align-items: flex-start;
    font-size: 12px;
    word-break: break-all;
  }
  .hint {
    font-size: 12px;
    margin: 0;
  }
  .inline {
    display: flex;
    gap: 6px;
    align-items: center;
  }
  .error {
    color: var(--danger);
  }
  button.danger {
    border-color: var(--danger);
    color: var(--danger);
  }
</style>
