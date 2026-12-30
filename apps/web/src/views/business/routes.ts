/** The addresses of the business, invoice and checkout screens, read by App.tsx. */
export type BusinessRoute =
  | { view: "businesses" }
  | { view: "business"; businessId: string }
  | { view: "new-invoice"; businessId: string }
  | { view: "invoice"; invoiceId: string }
  | { view: "invoice-receipt"; invoiceId: string; paymentId: string }
  | { view: "checkout" };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** `path` is the address after `#/`, without its query. */
export function parseBusinessRoute(path: string): BusinessRoute | null {
  const [head, first, second, third, fourth] = path.split("/");
  if (head === "business") {
    if (first === undefined || first === "") return { view: "businesses" };
    if (!UUID.test(first)) return null;
    if (second === undefined || second === "") return { view: "business", businessId: first };
    if (second === "new" && third === undefined) return { view: "new-invoice", businessId: first };
    return null;
  }
  if (head === "invoices" && first && UUID.test(first)) {
    if (second === undefined || second === "") return { view: "invoice", invoiceId: first };
    if (second === "receipts" && third && UUID.test(third) && fourth === undefined) return { view: "invoice-receipt", invoiceId: first, paymentId: third };
    return null;
  }
  // The checkout token stays in the fragment until CheckoutPage itself reads and removes it; it is never a prop.
  if (head === "checkout") return { view: "checkout" };
  return null;
}
