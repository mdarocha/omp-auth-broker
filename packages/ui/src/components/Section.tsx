import type { ComponentChildren } from "preact";

interface SectionProps {
    id: string;
    title: string;
    /** Shown before the title. */
    lead?: ComponentChildren;
    /** Shown opposite the title. */
    aside?: ComponentChildren;
    children: ComponentChildren;
}

export function Section({ id, title, lead, aside, children }: SectionProps) {
    const headingId = `${id}-heading`;
    return (
        <section className="section" aria-labelledby={headingId}>
            <div className="section__head">
                <div className="section__title">
                    {lead}
                    <h2 id={headingId}>{title}</h2>
                </div>
                {aside}
            </div>
            {children}
        </section>
    );
}
