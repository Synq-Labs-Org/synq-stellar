/** Opens the sheet when any step is refused because the data it needs is archived. */
import { useEffect, useState } from "react";
import { setRestoreNeededHandler } from "../../lib/api.ts";
import { WakeSheet } from "./WakeSheet.tsx";

export function WakeHost() {
  const [operationId, setOperationId] = useState<string | null>(null);
  useEffect(() => {
    setRestoreNeededHandler(setOperationId);
    return () => setRestoreNeededHandler(() => {});
  }, []);
  return operationId ? <WakeSheet key={operationId} operationId={operationId} onClose={() => setOperationId(null)} /> : null;
}
