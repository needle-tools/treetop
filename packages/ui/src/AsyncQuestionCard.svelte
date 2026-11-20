<script lang="ts">
  interface AsyncQuestionOption {
    label: string;
    description?: string;
  }
  export let questionId: string | undefined = undefined;
  export let text: string | undefined = undefined;
  export let options: readonly AsyncQuestionOption[] = [];
  export let answered = false;
  export let disabled = false;
  export let secret = false;
  export let value = "";
  export let submitLabel = "Send answer";
  export let onChange: ((answer: string) => void) | undefined = undefined;
  export let onAnswer:
    | ((questionId: string, answer: string) => void | Promise<void>)
    | undefined = undefined;
  let customAnswer = "";
  let lastValue: string | undefined;
  $: interactive = !!onChange || !!onAnswer;
  $: if (value !== lastValue) {
    customAnswer = options.some((option) => option.label === value)
      ? ""
      : value;
    lastValue = value;
  }
  function choose(answer: string, custom: boolean): void {
    customAnswer = custom ? answer : "";
    value = answer;
    lastValue = answer;
    onChange?.(answer);
  }
</script>

<div
  class="async-question"
  role="group"
  aria-label={text || "Question"}
  data-answered={answered || undefined}
>
  <div class="async-question-heading">Question</div>
  {#if text}<div class="async-question-prompt">{text}</div>{/if}
  {#if options.length}
    <div class="async-question-options">
      {#each options as option (option.label)}
        {#if interactive}
          <button
            type="button"
            disabled={answered || disabled || !questionId}
            aria-pressed={value === option.label && !customAnswer}
            title={option.description}
            on:click={() => choose(option.label, false)}
          >
            <span>{option.label}</span>
            {#if option.description}<small>{option.description}</small>{/if}
          </button>
        {:else}
          <div class="async-question-option">
            <span>{option.label}</span>
            {#if option.description}<small>{option.description}</small>{/if}
          </div>
        {/if}
      {/each}
    </div>
  {/if}
  {#if interactive && !answered}
    <label class="async-question-custom">
      <span>{options.length ? "Or write your own answer" : "Your answer"}</span>
      {#if secret}
        <input
          type="password"
          autocomplete="off"
          disabled={disabled || !questionId}
          value={customAnswer}
          on:input={(event) => choose(event.currentTarget.value, true)}
        />
      {:else}
        <textarea
          rows="2"
          disabled={disabled || !questionId}
          value={customAnswer}
          on:input={(event) => choose(event.currentTarget.value, true)}
        ></textarea>
      {/if}
    </label>
    {#if onAnswer}
      <div class="async-question-actions">
        <button
          type="button"
          disabled={disabled || !questionId || !value.trim()}
          on:click={() => questionId && onAnswer?.(questionId, value.trim())}
          >{submitLabel}</button
        >
      </div>
    {/if}
  {/if}
  {#if answered}<div class="async-question-answered">Answer sent</div>{/if}
</div>

<style>
  .async-question {
    display: grid;
    gap: 0.35rem;
    min-width: 0;
    padding: 0.3rem;
    border: 0;
    border-radius: var(--radius-sm);
    background: transparent;
  }
  .async-question-heading {
    color: var(--text-muted);
    font-size: 0.68rem;
    font-weight: 500;
  }
  .async-question-prompt {
    color: var(--text-1);
    font-size: 0.74rem;
    line-height: 1.35;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .async-question-options {
    display: flex;
    flex-wrap: wrap;
    gap: 0.35rem;
  }
  .async-question-options button,
  .async-question-option,
  .async-question-actions button {
    display: grid;
    gap: 0.15rem;
    min-height: 1.5rem;
    max-width: 100%;
    padding: 0.25rem 0.55rem;
    border: 1px solid var(--surface-3);
    border-radius: var(--radius-sm);
    color: var(--text-2);
    background: var(--surface-1);
    text-align: left;
    font: inherit;
    font-size: 0.68rem;
    font-weight: 500;
    line-height: 1.35;
    overflow-wrap: anywhere;
  }
  button:not(:disabled) {
    cursor: pointer;
  }
  button:not(:disabled):hover,
  button:focus-visible {
    color: var(--text-1);
    border-color: var(--status-clean);
  }
  button:focus-visible,
  input:focus-visible,
  textarea:focus-visible {
    outline: 1px solid var(--status-clean);
    outline-offset: 2px;
  }
  button[aria-pressed="true"] {
    border-color: var(--status-clean);
    background: color-mix(in srgb, var(--status-clean) 12%, var(--surface-1));
    color: var(--text-1);
  }
  button:disabled {
    opacity: 0.45;
    cursor: default;
  }
  .async-question-custom {
    display: grid;
    gap: 0.2rem;
    min-width: 0;
    color: var(--text-muted);
    font-size: 0.68rem;
  }
  .async-question-custom input,
  .async-question-custom textarea {
    box-sizing: border-box;
    min-width: 0;
    width: 100%;
    resize: vertical;
    border: 1px solid var(--surface-3);
    border-radius: var(--radius-sm);
    background: var(--surface-0);
    color: var(--text-1);
    padding: 0.3rem 0.38rem;
    font: inherit;
    font-size: 0.74rem;
    line-height: 1.35;
  }
  .async-question-actions {
    display: flex;
    justify-content: flex-end;
  }
  .async-question-options small,
  .async-question-answered {
    color: var(--text-muted);
    font-size: 0.68rem;
    font-weight: 400;
    line-height: 1.35;
  }
</style>
