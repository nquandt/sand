// The session list of @sand/ui-session, with its filters and search text in the address of the page.
import { useNavigate } from "@tanstack/react-router";
import { SessionListPane as SessionListView, type ListSearch } from "@sand/ui-session/components/session-list.tsx";

export type { ListSearch };

export function SessionListPane(props: { activeId?: string; search: ListSearch; wide: boolean }) {
  const navigate = useNavigate();
  const onSearch = (patch: Partial<ListSearch>) =>
    void navigate({ to: ".", search: (prev: ListSearch) => clean({ ...prev, ...patch }), replace: true });
  return <SessionListView {...props} onSearch={onSearch} />;
}

function clean(s: ListSearch): ListSearch {
  const o: ListSearch = {};
  if (s.q) o.q = s.q;
  if (s.backend) o.backend = s.backend;
  if (s.project) o.project = s.project;
  return o;
}
