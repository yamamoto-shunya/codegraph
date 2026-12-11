<script lang="ts">
  import { ApiFailure, fetchConstraints, type WireConstraintReport } from '../lib/api';
  import { live } from '../lib/live.svelte';

  interface Props {
    file: string;
    expanded?: boolean;
    title?: string;
  }

  let { file, expanded = true, title = 'Constraints & boundary rules' }: Props = $props();

  let opened = $state(false);
  let report = $state<WireConstraintReport | null>(null);
  let failure = $state<string | null>(null);
  let loading = $state(false);

  $effect(() => {
    opened = expanded;
  });

  $effect(() => {
    if (!opened) return;
    const wanted = file;
    void live.indexTick;
    const controller = new AbortController();
    loading = true;
    failure = null;
    report = null;
    fetchConstraints({ file: wanted }, controller.signal)
      .then((payload) => {
        if (controller.signal.aborted) return;
        report = payload.report ?? null;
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

  let lines = $derived(report?.text.split('\n').map((text) => ({ text, kind: lineKind(text) })) ?? []);

  function lineKind(text: string): string {
    if (text.startsWith('# ')) return 'title';
    if (text.startsWith('### ')) return 'section';
    if (text.startsWith('Constraints:')) return 'summary';
    if (/^- \[(DB|TYPE|VALUE)\]/.test(text)) return 'tier';
    if (/^- \[(high|medium|low)\]/i.test(text)) return 'mismatch';
    if (text.startsWith('>')) return 'note';
    if (text.startsWith('  -')) return 'rule';
    if (text.startsWith('-')) return 'item';
    return 'plain';
  }

  function clean(text: string): string {
    return text.replace(/^#{1,3}\s*/, '').replace(/^>\s*/, '').trim();
  }
</script>

<section class="constraint-report">
  <button
    type="button"
    class="toggle"
    aria-expanded={opened}
    onclick={() => (opened = !opened)}
  >
    <span>{title}</span>
    <span class="counts">
      {#if report}
        {report.shown} rules · {report.mismatches} mismatches
      {:else}
        {opened ? 'Hide' : 'Show'}
      {/if}
    </span>
    <span aria-hidden="true">{opened ? '−' : '+'}</span>
  </button>

  {#if opened}
    {#if failure}
      <p class="state">Could not read constraints — {failure}</p>
    {:else if loading && report === null}
      <p class="state">Reading indexed constraints…</p>
    {:else if report}
      <div class="report" aria-live="polite">
        {#each lines as line, i (i)}
          {#if line.text === ''}
            <div class="gap"></div>
          {:else}
            <div class={`line ${line.kind}`} class:indented={line.text.startsWith('  ')}>
              {clean(line.text)}
            </div>
          {/if}
        {/each}
      </div>
    {/if}
  {/if}
</section>

<style>
  .constraint-report {
    margin-top: 16px;
    border: 1px solid var(--rule-soft);
    background: var(--paper);
  }

  .toggle {
    display: flex;
    width: 100%;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 9px 12px;
    border: 0;
    background: var(--paper-2);
    color: var(--ink);
    font: 600 12px var(--sans);
    text-align: left;
    cursor: pointer;
  }

  .counts {
    margin-left: auto;
    color: var(--ink-3);
    font: 11px var(--mono);
    font-weight: 400;
  }

  .state {
    margin: 0;
    padding: 12px;
    color: var(--ink-3);
    font-size: 12px;
    line-height: 1.5;
  }

  .report {
    padding: 10px 12px 12px;
    color: var(--ink-2);
    font: 11.5px/1.55 var(--mono);
    overflow-wrap: anywhere;
  }

  .line.title {
    color: var(--ink);
    font-size: 12.5px;
    font-weight: 600;
  }

  .line.section {
    margin-top: 5px;
    color: var(--ink);
    font-weight: 600;
  }

  .line.summary {
    color: var(--ink-3);
  }

  .line.tier {
    margin-top: 4px;
    color: var(--accent);
    font-weight: 600;
  }

  .line.mismatch {
    color: var(--amber);
    font-weight: 600;
  }

  .line.note {
    color: var(--ink-3);
    font: 11px/1.5 var(--sans);
  }

  .line.indented {
    padding-left: 12px;
  }

  .gap {
    height: 5px;
  }
</style>
