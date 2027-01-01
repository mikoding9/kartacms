/** What `read_guide` answers: the order of the tools, then the guide for agents (D-244), which speaks of calls. */
import { agentGuide } from "../agents/guide.js";

const WITH_TOOLS = `# Making a map with these tools

1. list_layers, then describe_layer for each layer that fits the question.
2. summarise_field and sample_features, to know the values before choosing colours or classes.
3. create_map with the layers, the lowest first. The map is private.
4. save_map with a \`style\` for each layer, a view, and a design if the page needs one.
5. check_map. Mend what it finds, and save again.
6. Give the person the map's address. Only a person makes a map public.

When no layer has the answer, but two together do, make_layer makes a new one from them. Try the recipe with \`checkOnly\` first. list_custom_tools has what its \`custom\` step can use.

The guide below is written for the web API. You have these tools instead: skip its scripts and its key, and take from it the rules, how styles, legends and pages are written, and the mistakes to avoid. What an example sends as a layer's style or as \`design\` is what save_map takes.

`;

export const guideText = (): string => WITH_TOOLS + agentGuide();
