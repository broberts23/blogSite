/**
 * Wrap markdown tables in a scroll region so wide GFM tables stay inside the
 * prose column instead of stretching the page.
 */
export default function rehypeTableWrap() {
  return (tree) => {
    const visit = (node, index, parent) => {
      if (
        node.type === 'element' &&
        node.tagName === 'table' &&
        parent &&
        typeof index === 'number' &&
        parent.tagName !== 'div'
      ) {
        parent.children[index] = {
          type: 'element',
          tagName: 'div',
          properties: {
            className: ['table-scroll'],
            tabIndex: 0,
          },
          children: [node],
        };
        return;
      }

      if (Array.isArray(node.children)) {
        for (let i = 0; i < node.children.length; i++) {
          visit(node.children[i], i, node);
        }
      }
    };

    visit(tree, undefined, undefined);
  };
}
