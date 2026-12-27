import { lazy, type ComponentType } from "react";

import { useStore, type ModalName } from "../store/useStore";
import { LoadBoundary } from "./LoadBoundary";

// Keep one stable component per tool. Import its code on the first request,
// leaving the grid mounted and its selection and scroll position intact.
type ToolProps = { onClose: () => void; onExportDuplicates: () => void };

function tool(load: () => Promise<ComponentType<ToolProps>>) {
  return lazy(async () => ({ default: await load() }));
}

const tools = {
  sort: tool(async () => (await import("./SortDialog")).SortDialog),
  export: tool(async () => (await import("./ExportDialog")).ExportDialog),
  summaries: tool(async () => (await import("./SummaryPanel")).SummaryPanel),
  filter: tool(async () => (await import("./FilterDialog")).FilterDialog),
  profiles: tool(async () => (await import("./ProfilesDialog")).ProfilesDialog),
  transform: tool(async () => (await import("./TransformDialog")).TransformDialog),
  dedup: tool(async () => (await import("./DedupDialog")).DedupDialog),
  compare: tool(async () => (await import("./CompareDialog")).CompareDialog),
  shortcuts: tool(async () => (await import("./ShortcutsDialog")).ShortcutsDialog),
  copyAs: tool(async () => (await import("./CopyAsDialog")).CopyAsDialog),
  cluster: tool(async () => (await import("./ClusterDialog")).ClusterDialog),
  semantic: tool(async () => (await import("./SemanticDialog")).SemanticDialog),
  schema: tool(async () => (await import("./SchemaDialog")).SchemaDialog),
  dictionary: tool(async () => (await import("./DictionaryDialog")).DictionaryDialog),
  crossval: tool(async () => (await import("./CrossValDialog")).CrossValDialog),
  repair: tool(async () => (await import("./RepairDialog")).RepairDialog),
  outlier: tool(async () => (await import("./OutlierDialog")).OutlierDialog),
  append: tool(async () => (await import("./AppendDialog")).AppendDialog),
  join: tool(async () => (await import("./JoinDialog")).JoinDialog),
  groupBy: tool(async () => (await import("./GroupByDialog")).GroupByDialog),
  sampling: tool(async () => (await import("./SamplingDialog")).SamplingDialog),
  tagToColumn: tool(async () => (await import("./TagToColumnDialog")).TagToColumnDialog),
  annotationExport: tool(
    async () => (await import("./AnnotationExportDialog")).AnnotationExportDialog,
  ),
  reshape: tool(async () => (await import("./ReshapeDialog")).ReshapeDialog),
  recipes: tool(async () => (await import("./RecipeDialog")).RecipeDialog),
  pii: tool(async () => (await import("./PiiDialog")).PiiDialog),
  recovery: tool(async () => (await import("./RecoveryDialog")).RecoveryDialog),
  dialect: tool(async () => (await import("./DialectDialog")).DialectDialog),
  views: tool(async () => (await import("./ViewsDialog")).ViewsDialog),
  highlight: tool(async () => (await import("./HighlightRulesDialog")).HighlightRulesDialog),
  pasteSpecial: tool(async () => (await import("./PasteSpecialDialog")).PasteSpecialDialog),
  jsonExport: tool(async () => (await import("./JsonExportDialog")).JsonExportDialog),
  columnarExport: tool(async () => (await import("./ColumnarExportDialog")).ColumnarExportDialog),
  excelExport: tool(async () => (await import("./ExcelExportDialog")).ExcelExportDialog),
} satisfies Record<ModalName, ComponentType<ToolProps>>;

export function ToolDialog() {
  const name = useStore((s) => s.activeModal);
  const setModal = useStore((s) => s.setModal);
  const documentId = useStore((s) => s.activeId);
  if (!name) return null;

  const Dialog = tools[name];
  const close = () => {
    if (name === "tagToColumn") useStore.getState().closeTagToColumn();
    else setModal(null);
  };
  return (
    <LoadBoundary key={name} onClose={close}>
      <Dialog
        key={name === "dialect" ? documentId : undefined}
        onClose={close}
        onExportDuplicates={() => setModal("export")}
      />
    </LoadBoundary>
  );
}
