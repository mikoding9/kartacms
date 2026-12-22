/** An explore route: /explore or /explore/… (D-122), served by the viewer page (D-073). */
export const isExplorePath = (path: string) => /^\/explore(\/|$)/.test(path);
