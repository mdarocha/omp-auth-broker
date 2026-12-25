import type { ComponentChildren } from "preact";

interface SectionProps {
    id: string;
    title: string;
    /** Shown opposite the title. */
    aside?: ComponentChildren;
    children: ComponentChildren;
}

export function Section({ id, title, aside, children }: SectionProps) {
    const headingId = `${id}-heading`;
    return (
        <section className="section" aria-labelledby={headingId}>
            <div className="section__head">
                <h2 id={headingId}>{title}</h2>
                {aside}
            </div>
            {children}
        </section>
    );
}
