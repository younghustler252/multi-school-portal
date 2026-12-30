export function RecoveryCodes({ codes }: { codes: string[] }) {
	return (
		<div className="space-y-2">
			<p className="text-sm text-muted-foreground">Each code works once if you lose your phone. They are shown only now: keep them somewhere safe.</p>
			<ul aria-label="Recovery codes" className="space-y-1 rounded-md bg-muted px-3 py-2 font-mono text-sm">
				{codes.map((c) => <li key={c}>{c}</li>)}
			</ul>
		</div>
	);
}
