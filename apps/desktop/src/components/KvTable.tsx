/** Names and values as received (headers, gRPC metadata and trailers): long names wrap. */
export function KvTable({ rows }: { rows: Array<[string, string]> }) {
  return (
    <div className="overflow-auto h-full">
      <table className="w-full text-sm table-fixed">
        <tbody>
          {rows.map(([k, v], i) => (
            <tr key={i} className="border-b border-line">
              <td className="px-3 py-1 mono text-muted w-1/3 align-top break-all">{k}</td>
              <td className="px-3 py-1 mono break-all" data-secret-of={k}>{v}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
