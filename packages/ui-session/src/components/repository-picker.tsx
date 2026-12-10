import { useMemo, useState } from "react";
import { FolderGit2, X } from "lucide-react";
import { cn } from "../lib/utils.ts";
import { Input } from "./ui/input.tsx";

export interface RepositoryPickerOption {
  key: string;
  private?: boolean;
  pushedAt?: string | null;
  bound?: boolean;
}

export interface RepositoryPickerProps {
  label: string;
  repositories: readonly (string | RepositoryPickerOption)[];
  selected: readonly string[];
  onChange: (selected: string[]) => void;
  /** Sand chat accepts several clone targets; other apps can bind one repository at a time. */
  multiple?: boolean;
  loading?: boolean;
  className?: string;
}

/** A searchable, touch-friendly repository list that also accepts an arbitrary key or Git URL. */
export function RepositoryPicker({
  label,
  repositories,
  selected,
  onChange,
  multiple = true,
  loading = false,
  className,
}: RepositoryPickerProps) {
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const options = useMemo(() => repositories.map((repository) => typeof repository === "string"
    ? { key: repository }
    : repository), [repositories]);
  const normalizedQuery = query.trim().toLowerCase();
  const filtered = options.filter((repository) =>
    repository.key.toLowerCase().includes(normalizedQuery) &&
    !(multiple && selected.some((key) => key.toLowerCase() === repository.key.toLowerCase())));
  const exactMatch = options.some((repository) => repository.key.toLowerCase() === normalizedQuery);

  const choose = (key: string) => {
    if (multiple) {
      if (!selected.some((value) => value.toLocaleLowerCase() === key.toLocaleLowerCase())) onChange([...selected, key]);
    } else {
      onChange([key]);
    }
    setQuery("");
    setOpen(false);
  };

  return (
    <div className={cn("flex min-w-0 flex-col gap-1.5", className)}>
      <label className="text-xs font-medium text-muted-foreground">
        {label}
        <Input
          aria-label={`${label} search or key`}
          autoComplete="off"
          className="mt-1 h-10 text-[16px]"
          onChange={(event) => { setQuery(event.target.value); setOpen(true); }}
          onFocus={() => setOpen(true)}
          placeholder="Search or type owner/name or URL"
          value={query}
        />
      </label>
      {selected.length > 0 && (
        <ul aria-label="Selected repositories" className="flex flex-wrap gap-1">
          {selected.map((key) => (
            <li key={key} className="inline-flex min-w-0 items-center gap-1 rounded-md border border-border bg-muted py-0.5 pl-2 font-mono text-xs">
              <FolderGit2 aria-hidden="true" className="size-3 shrink-0 text-muted-foreground" />
              <span className="max-w-[min(70vw,24rem)] truncate">{key}</span>
              <button
                aria-label={`Remove ${key}`}
                className="inline-flex size-10 shrink-0 items-center justify-center rounded-md hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
                onClick={() => onChange(selected.filter((value) => value !== key))}
                type="button"
              >
                <X aria-hidden="true" className="size-3.5" />
              </button>
            </li>
          ))}
        </ul>
      )}
      {open && (
        <div className="overflow-hidden rounded-md border border-border bg-background shadow-sm">
          {loading && <p className="px-3 py-2 text-xs text-muted-foreground">Loading repositories…</p>}
          <ul aria-label={`${label} choices`} className="scrollbar-thin max-h-48 overflow-y-auto">
            {filtered.map((repository) => (
              <li key={repository.key}>
                <button
                  aria-disabled={repository.bound || undefined}
                  aria-label={repository.bound ? `${repository.key}, already added` : repository.key}
                  className="flex min-h-10 w-full items-center gap-2 px-3 py-2 text-left text-sm hover:bg-accent disabled:cursor-not-allowed disabled:opacity-60"
                  disabled={repository.bound}
                  onClick={() => choose(repository.key)}
                  type="button"
                >
                  <FolderGit2 aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1 truncate font-mono text-xs">{repository.key}</span>
                  <span className="shrink-0 text-[11px] text-muted-foreground">
                    {repository.bound ? "Already added" : repository.private ? "Private" : "Public"}
                    {repository.pushedAt ? ` · ${repository.pushedAt.slice(0, 10)}` : ""}
                  </span>
                </button>
              </li>
            ))}
            {normalizedQuery && !exactMatch && (
              <li>
                <button
                  className="flex min-h-10 w-full items-center gap-2 px-3 py-2 text-left text-sm hover:bg-accent"
                  onClick={() => choose(query.trim())}
                  type="button"
                >
                  <span className="min-w-0 flex-1 truncate">Use what I typed: <span className="font-mono">{query.trim()}</span></span>
                </button>
              </li>
            )}
            {!loading && filtered.length === 0 && (!normalizedQuery || exactMatch) && (
              <li className="px-3 py-2 text-xs text-muted-foreground">No matching repositories.</li>
            )}
          </ul>
        </div>
      )}
    </div>
  );
}
