// Reconstructed from outside read 3. The verdict belongs before any unclosed block.
const fence = "```sh\nCANARY.\n```";
const tildes = "~~~sh\nCANARY.\n~~~";
const blocks = {
  details: "<details>\n<summary>Show</summary>\n" + fence + "\n</details>",
  div: "<div>\n" + fence + "\n</div>",
  "tilde div": "<div>\n" + tildes + "\n</div>",
  "list div": "- <div>\n  " + fence.replaceAll("\n", "\n  ") + "\n  </div>",
  "closing div": "</div>\n" + fence,
  comment: "<!--\n" + fence + "\n-->",
  pre: "<pre><code>CANARY.</code></pre>",
  "blank details": "<details>\n\n" + fence + "\n\n</details>",
  "indented false close": "```js\n    ```\nCANARY.\n```",
  "dual list": "- - ```js\n    CANARY.\n    ```",
  "nested quote": "- -  > ```js\n     > CANARY.\n     > ```",
  "numbered quote": "123. > ```js\n     > CANARY.\n     > ```",
  tabs: "\tCANARY.",
  fence,
  tildes,
  dash: "- ```ts\n  CANARY.\n  ```",
  numbered: "1. ```sh\n   CANARY.\n   ```",
  quoted: "> ```\n> CANARY.\n> ```",
  "quoted list": "> - ```py\n>   CANARY.\n>   ```",
  "long fence": "````\n```\nCANARY.\n````",
  "short close": "~~~~\n~~~\nCANARY.\n~~~~",
  "mixed delimiters": "```\n~~~\nCANARY.\n```",
  "three spaces": "   " + fence,
  "tab list": "-\t```\n\tCANARY.\n\t```",
  "blank div": "<div>\n\n" + tildes + "\n\n</div>",
};
export const speechCases = [
  ...Object.entries(blocks).map(([name, block]) => ({ name, text: block + "\n\nVerdict." })),
  { name: "unclosed", text: "Verdict.\n\n```\nCANARY." },
  { name: "unclosed tilde", text: "Verdict.\n\n~~~\nCANARY." },
  { name: "task", text: "- [ ] ~~~sale~~~ ends today.\n\nVerdict." },
  { name: "strike", text: "The ~~sale~~ ends today.\n\nVerdict." },
  { name: "ordinary", text: "The sale ends today.\n\nVerdict." },
];

export function checkSpeech(name: string, input: string, output: string) {
  const failures = [];
  if (output.includes("CANARY")) failures.push(name + " exposed code");
  if (!output.includes("Verdict")) failures.push(name + " lost verdict");
  if (input.includes("sale") && !output.includes("sale")) failures.push(name + " lost sale");
  return failures;
}
