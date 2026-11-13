export function Warnings({ warnings }: { warnings: string[] }) {
  return (
    <section className="panel warnings">
      <header className="panel-head">
        <h2>Warnings</h2>
        {warnings.length > 0 && <span className="count">{warnings.length}</span>}
      </header>
      {warnings.length === 0 ? (
        <p className="muted pad">No warnings.</p>
      ) : (
        <ul>
          {warnings.map((w, i) => (
            <li key={i}>{w}</li>
          ))}
        </ul>
      )}
    </section>
  );
}
