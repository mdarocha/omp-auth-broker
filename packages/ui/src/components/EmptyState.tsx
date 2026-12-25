export function EmptyState({ title, hint }: { title: string; hint: string }) {
    return (
        <div className="empty-state empty-state--compact">
            <p>{title}</p>
            <span>{hint}</span>
        </div>
    );
}
