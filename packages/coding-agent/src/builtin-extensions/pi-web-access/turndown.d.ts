declare module "turndown" {
	/** Converts HTML to Markdown. Only the parts extract.ts uses are declared. */
	export default class TurndownService {
		constructor(options?: { headingStyle?: "setext" | "atx"; codeBlockStyle?: "indented" | "fenced" });
		turndown(html: string): string;
	}
}
