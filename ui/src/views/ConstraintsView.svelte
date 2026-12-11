<script lang="ts">
  import { ApiFailure, canDrawConstraints, fetchConstraints, type WireConstraintEntry, type WireConstraints } from '../lib/api';
  import ConstraintReportPanel from '../components/ConstraintReportPanel.svelte';
  import { fileHref } from '../lib/navigation';
  import { live } from '../lib/live.svelte';

  const PAGE_SIZE = 100;
  const available = canDrawConstraints();

  let payload = $state<WireConstraints | null>(null);
  let failure = $state<string | null>(null);
  let loading = $state(available);
  let query = $state('');
  let tier = $state<'all' | 'db' | 'type' | 'value'>('all');
  let page = $state(0);

  $effect(() => {
    if (!available) return;
    const q = query.trim();
    const selectedTier = tier;
    const offset = page * PAGE_SIZE;
    void live.indexTick;
    const controller = new AbortController();
    loading = true;
    failure = null;
    fetchConstraints(
      { query: q, ...(selectedTier === 'all' ? {} : { tier: selectedTier }), offset, limit: PAGE_SIZE },
      controller.signal
    )
      .then((next) => {
        if (controller.signal.aborted) return;
        payload = next;
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return;
        failure = cause instanceof ApiFailure ? cause.message : 'The constraints could not be read.';
      })
      .finally(() => {
        if (!controller.signal.aborted) loading = false;
      });
    return () => controller.abort();
  });

  let groups = $derived(groupByFile(payload?.entries ?? []));
  let pages = $derived(payload ? Math.max(1, Math.ceil(payload.total / PAGE_SIZE)) : 1);
  let first = $derived(payload && payload.total > 0 ? payload.offset + 1 : 0);
  let last = $derived(payload ? Math.min(payload.offset + payload.entries.length, payload.total) : 0);

  function groupByFile(entries: WireConstraintEntry[]): Array<{ file: string; entries: WireConstraintEntry[] }> {
    const byFile = new Map<string, WireConstraintEntry[]>();
    for (const entry of entries) {
      const rows = byFile.get(entry.file);
      if (rows) rows.push(entry);
      else byFile.set(entry.file, [entry]);
    }
    return [...byFile].map(([file, rows]) => ({ file, entries: rows }));
  }

  function searchChanged(event: Event): void {
    query = (event.currentTarget as HTMLInputElement).value;
    page = 0;
  }

  function chooseTier(value: 'all' | 'db' | 'type' | 'value'): void {
    tier = value;
    page = 0;
  }
</script>

<div class="scroll">
  <header class="head">
    <h2>Constraints</h2>
    <p>
      Indexed rules grouped by database, type and value. Select a file's report to see its effective
      bounds, cross-tier mismatches, validation bindings and deviation paths.
    </p>
  </header>

  {#if !available}
    <p class="state">This embedded viewer has not connected a constraint data source.</p>
  {:else}
    <div class="controls">
      <label class="search">
        <span>Filter rules</span>
        <input
          type="search"
          value={query}
          oninput={searchChanged}
          placeholder="Field, owner, or file"
          aria-label="Filter constraints by field, owner, or file"
        />
      </label>
      <div class="tiers" role="group" aria-label="Filter by tier">
        {#each [['all', 'All'], ['db', 'DB'], ['type', 'TYPE'], ['value', 'VALUE']] as option}
          <button
            type="button"
            class:active={tier === option[0]}
            onclick={() => chooseTier(option[0] as 'all' | 'db' | 'type' | 'value')}
          >{option[1]}</button>
        {/each}
      </div>
    </div>

    {#if failure}
      <p class="state">Could not read constraints — {failure}</p>
    {:else if loading && payload === null}
      <p class="state">Reading indexed constraints…</p>
    {:else if payload}
      <div class="summary">
        <div class="counts">
          <span>{payload.counts.db} DB</span>
          <span>{payload.counts.type} TYPE</span>
          <span>{payload.counts.value} VALUE</span>
        </div>
        <span class="range">
          {#if payload.total > 0}
            Showing {first}–{last} of {payload.total}
          {:else}
            No matching rules
          {/if}
        </span>
      </div>

      {#if groups.length === 0}
        <p class="state">
          {payload.total === 0 && query === '' && tier === 'all'
            ? 'No constraints were extracted into this index. That does not prove the project has no runtime validation.'
            : 'No indexed constraints match this filter.'}
        </p>
      {:else}
        <div class="groups">
          {#each groups as group (group.file)}
            <section class="filegroup">
              <div class="filehead">
                <a href={fileHref(group.file)}>{group.file}</a>
                <span>{group.entries.length} {group.entries.length === 1 ? 'rule' : 'rules'}</span>
              </div>
              <div class="rules">
                {#each group.entries as entry (entry.id)}
                  <div class="rule">
                    <span class={`tier ${entry.tier}`}>{entry.tier.toUpperCase()}</span>
                    <span class="target">{entry.owner ? `${entry.owner}.` : ''}{entry.target}</span>
                    <span class="kind">{entry.ruleKind.replace(/_/g, ' ')}</span>
                    <a class="line" href={fileHref(group.file, { source: true, line: entry.line })}
                      >L{entry.line}</a
                    >
                  </div>
                {/each}
              </div>
              <ConstraintReportPanel
                file={group.file}
                expanded={false}
                title="Effective rules & cross-tier report"
              />
            </section>
          {/each}
        </div>
      {/if}

      {#if pages > 1}
        <nav class="pagination" aria-label="Constraint pages">
          <button type="button" disabled={page === 0} onclick={() => (page -= 1)}>Previous</button>
          <span>Page {page + 1} of {pages}</span>
          <button type="button" disabled={page + 1 >= pages} onclick={() => (page += 1)}>Next</button>
        </nav>
      {/if}
    {/if}
  {/if}
</div>

<style>
  .scroll {
    height: 100%;
    overflow: auto;
    padding-bottom: 40px;
  }

  .head {
    max-width: 900px;
    padding: 26px 40px 10px;
  }

  .head h2 {
    margin: 0 0 6px;
    font-size: 20px;
    font-weight: 600;
  }

  .head p {
    margin: 0;
    color: var(--ink-2);
    font-size: 13px;
    line-height: 1.5;
  }

  .controls,
  .summary,
  .groups,
  .pagination {
    max-width: 900px;
    margin-left: 40px;
    margin-right: 40px;
  }

  .controls {
    display: flex;
    flex-wrap: wrap;
    align-items: end;
    justify-content: space-between;
    gap: 12px;
    margin-top: 12px;
    padding: 10px 0;
    border-top: 1px solid var(--rule-soft);
    border-bottom: 1px solid var(--rule-soft);
  }

  .search {
    display: grid;
    gap: 4px;
    color: var(--ink-3);
    font-size: 11px;
  }

  .search input {
    width: min(390px, 70vw);
    padding: 7px 9px;
    border: 1px solid var(--rule-soft);
    background: var(--paper);
    color: var(--ink);
    font: 12px var(--mono);
  }

  .tiers {
    display: flex;
    gap: 4px;
  }

  .tiers button,
  .pagination button {
    padding: 5px 8px;
    border: 1px solid var(--rule-soft);
    background: var(--paper);
    color: var(--ink-2);
    font: 11px var(--mono);
    cursor: pointer;
  }

  .tiers button.active {
    border-color: var(--accent-line);
    background: var(--accent-soft);
    color: var(--accent);
  }

  .summary {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    gap: 8px;
    margin-top: 12px;
    color: var(--ink-3);
    font: 11px var(--mono);
  }

  .counts {
    display: flex;
    gap: 12px;
  }

  .groups {
    margin-top: 8px;
    border: 1px solid var(--rule-soft);
  }

  .filegroup {
    padding: 10px 14px 12px;
    border-bottom: 1px solid var(--rule-faint);
  }

  .filegroup:last-child {
    border-bottom: 0;
  }

  .filehead {
    display: flex;
    justify-content: space-between;
    gap: 12px;
    color: var(--ink-3);
    font: 11px var(--mono);
  }

  .filehead a {
    overflow: hidden;
    color: var(--ink-2);
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .rules {
    display: grid;
    gap: 4px;
    margin-top: 7px;
  }

  .rule {
    display: grid;
    grid-template-columns: 58px minmax(0, 1fr) max-content 52px;
    align-items: baseline;
    gap: 8px;
    padding: 4px 6px;
    border: 1px solid transparent;
    font-size: 11.5px;
  }

  .rule:hover {
    background: var(--press);
  }

  .tier {
    width: max-content;
    padding: 1px 5px;
    border: 1px solid var(--rule-soft);
    color: var(--ink-2);
    font: 10px var(--mono);
  }

  .tier.db {
    border-color: var(--accent-line);
    color: var(--accent);
  }

  .tier.type {
    border-color: var(--amber);
    color: var(--amber);
  }

  .tier.value {
    color: var(--ink-2);
  }

  .target {
    overflow: hidden;
    color: var(--ink);
    font-family: var(--mono);
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .kind,
  .line {
    color: var(--ink-3);
    font-size: 10.5px;
  }

  .line {
    font-family: var(--mono);
    text-align: right;
  }

  .state {
    max-width: 900px;
    margin: 16px 40px;
    color: var(--ink-3);
    font-size: 12.5px;
    line-height: 1.5;
  }

  .pagination {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 12px;
    margin-top: 14px;
    color: var(--ink-3);
    font: 11px var(--mono);
  }

  .pagination button:disabled {
    opacity: 0.45;
    cursor: default;
  }

  @media (max-width: 720px) {
    .head {
      padding-left: 18px;
      padding-right: 18px;
    }

    .controls,
    .summary,
    .groups,
    .pagination,
    .state {
      margin-left: 18px;
      margin-right: 18px;
    }
  }
</style>
