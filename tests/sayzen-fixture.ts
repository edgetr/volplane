// Synthetic copies using the two shapes produced by Sayzen's task editor.
export const labels = [
  'Mira: Send the draft by Friday',
  'İpek: Gözden geçir 👋',
  'Confirm A & B < v2'
] as const
export function copiedTasks(...tasks: string[]) {
  const marker = 'class="sz-open-tasks-v1-' + tasks.length + '"'
  const contents = tasks.map((text) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;'))
  const items = contents.map(
    (label) =>
      '<li data-checked="false" data-type="taskItem"><label><input type="checkbox"><span></span></label><div><p>' +
      label +
      '</p></div></li>'
  )
  return {
    'text/plain': tasks.join('\n\n\n\n'),
    'text/html':
      tasks.length === 1
        ? '<p data-pm-slice="1 1 [&quot;taskList&quot;,null,&quot;taskItem&quot;,{&quot;checked&quot;:false}]" ' +
          marker +
          '>' +
          contents[0] +
          '</p>'
        : '<ul data-type="taskList" data-pm-slice="3 3 []" ' +
          marker +
          '>' +
          items.join('') +
          '</ul>'
  }
}
