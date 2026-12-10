// A select of the models that the account can use, grouped by provider (an optgroup for each provider).
import type { ModelChoice } from "@sand/client-core/types.ts";

/** The models in groups, in the sequence of the control plane. A value that the list does not have stays selectable. */
export function groupModels(models: ModelChoice[], value: string | undefined): { provider: string; models: ModelChoice[] }[] {
  const groups = new Map<string, ModelChoice[]>();
  for (const m of models) groups.set(m.provider, [...(groups.get(m.provider) ?? []), m]);
  if (value && !models.some((m) => m.id === value)) {
    const slash = value.indexOf("/");
    const provider = slash > 0 ? value.slice(0, slash) : "current";
    groups.set(provider, [...(groups.get(provider) ?? []), { id: value, provider, label: slash > 0 ? value.slice(slash + 1) : value }]);
  }
  return [...groups].map(([provider, list]) => ({ provider, models: list }));
}

export function ModelSelect({ value, models, onChange, label = "Model", disabled, className, placeholder }: {
  value: string | undefined; models: ModelChoice[]; onChange: (model: string) => void;
  label?: string; disabled?: boolean; className?: string; placeholder?: string;
}) {
  return (
    <select aria-label={label} value={value ?? ""} disabled={disabled} onChange={(e) => onChange(e.target.value)} className={className}>
      {!value && <option value="">{placeholder ?? "Choose a model"}</option>}
      {groupModels(models, value).map((g) => (
        <optgroup key={g.provider} label={g.provider}>
          {g.models.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
        </optgroup>
      ))}
    </select>
  );
}
