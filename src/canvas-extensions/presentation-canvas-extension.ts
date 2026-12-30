import { Menu, Notice, displayTooltip } from 'obsidian'
import { BBox, Canvas, CanvasEdge, CanvasElement, CanvasNode, Position, Size } from 'src/@types/Canvas'
import { CanvasGroupNodeData, Side } from 'src/@types/AdvancedJsonCanvas'
import BBoxHelper from "src/utils/bbox-helper"
import CanvasHelper from "src/utils/canvas-helper"
import CanvasExtension from './canvas-extension'
import { NodeSide } from 'obsidian/canvas'

const START_SLIDE_NAME = 'Start Slide'
const DEFAULT_SLIDE_NAME = 'New Slide'
const ARROW_SIDE_MAPPINGS: Record<string, NodeSide> = {
  'ArrowRight': 'right',
  'ArrowDown': 'bottom',
  'ArrowLeft': 'left',
  'ArrowUp': 'top'
}
const LETTER_SHORTCUTS = 'abcdefghijklmnopqrstuvwxyZABCDEFGHIJKLMNOPQRSTUVWXYZ';

export default class PresentationCanvasExtension extends CanvasExtension {
  savedViewport: { x: number, y: number, zoom: number } = { x: 0, y: 0, zoom: 1 }
  isPresentationMode = false
  isWaitingForLetterInput = false
  visitedNodeIds: string[] = []
  traveledEdges: string[] = []
  edgeLabels: Map<string, string> = new Map()
  fullscreenListener: ((e: Event) => void) | null = null
  fullscreenModalObserver: MutationObserver | null = null
  presentationUsesFullscreen = false

  isEnabled() { return 'presentationFeatureEnabled' as const }

  init() {
    /* Add wrap in slide option to context menu */
    this.plugin.registerEvent(this.plugin.app.workspace.on(
      'canvas:selection-menu',
      (menu: Menu, canvas: Canvas) => {
        menu.addItem((item) =>
          item
            .setTitle('Wrap in slide')
            .setIcon('gallery-vertical')
            .onClick(() => this.addSlide(canvas, undefined,
              BBoxHelper.enlargeBBox(BBoxHelper.combineBBoxes(
                [...canvas.selection.values()].map((element: CanvasElement) => element.getBBox())
              ), this.plugin.settings.getSetting('wrapInSlidePadding'))
            ))
        )
      }
    ))

    this.plugin.addCommand({
      id: 'create-new-slide',
      name: 'Create new slide',
      checkCallback: CanvasHelper.canvasCommand(
        this.plugin,
        (canvas: Canvas) => !canvas.readonly && !this.isPresentationMode,
        (canvas: Canvas) => this.addSlide(canvas)
      )
    })

    this.plugin.addCommand({
      id: 'set-start-node',
      name: 'Set start node',
      checkCallback: CanvasHelper.canvasCommand(
        this.plugin,
        (canvas: Canvas) => !canvas.readonly && !this.isPresentationMode && canvas.getSelectionData().nodes.length === 1,
        (canvas: Canvas) => this.setStartNode(canvas, canvas.nodes.get(canvas.getSelectionData().nodes[0].id))
      )
    })

    this.plugin.addCommand({
      id: 'start-presentation',
      name: 'Start presentation',
      checkCallback: CanvasHelper.canvasCommand(
        this.plugin,
        (_canvas: Canvas) => !this.isPresentationMode,
        (canvas: Canvas) => void this.startPresentation(canvas)
      )
    })

    this.plugin.addCommand({
      id: 'continue-presentation',
      name: 'Continue presentation',
      checkCallback: CanvasHelper.canvasCommand(
        this.plugin,
        (_canvas: Canvas) => !this.isPresentationMode,
        (canvas: Canvas) => void this.startPresentation(canvas, true)
      )
    })

    this.plugin.addCommand({
      id: 'end-presentation',
      name: 'End presentation',
      checkCallback: CanvasHelper.canvasCommand(
        this.plugin,
        (_canvas: Canvas) => this.isPresentationMode,
        (canvas: Canvas) => this.endPresentation(canvas)
      )
    })

    this.plugin.addCommand({
      id: 'previous-node',
      name: 'Previous node',
      checkCallback: CanvasHelper.canvasCommand(
        this.plugin,
        (_canvas: Canvas) => this.isPresentationMode,
        (canvas: Canvas) => this.previousNode(canvas)
      )
    })

    this.plugin.addCommand({
      id: 'next-node',
      name: 'Next node',
      checkCallback: CanvasHelper.canvasCommand(
        this.plugin,
        (_canvas: Canvas) => this.isPresentationMode,
        (canvas: Canvas) => this.nextNode(canvas)
      )
    })

    // Register events
    this.plugin.registerEvent(this.plugin.app.workspace.on(
      'advanced-canvas:canvas-changed',
      (canvas: Canvas) => this.onCanvasChanged(canvas)
    ))

    this.plugin.registerEvent(this.plugin.app.workspace.on(
      'advanced-canvas:popup-menu-created',
      (canvas: Canvas) => this.onPopupMenuCreated(canvas)
    ))
  }

  onCanvasChanged(canvas: Canvas): void {
    CanvasHelper.addCardMenuOption(
      canvas,
      CanvasHelper.createCardMenuOption(
        canvas,
        {
          id: 'new-slide',
          label: 'Drag to add slide',
          icon: 'gallery-vertical'
        },
        () => this.getDefaultSlideSize(),
        (canvas: Canvas, pos: Position) => this.addSlide(canvas, pos)
      )
    )
  }

  onPopupMenuCreated(canvas: Canvas): void {
    if (!this.plugin.settings.getSetting('showSetStartNodeInPopup')) return

    // If the canvas is readonly or there are multiple/no nodes selected, return
    const selectedNodesData = canvas.getSelectionData().nodes
    if (canvas.readonly || selectedNodesData.length !== 1 || canvas.selection.size > 1) return

    const selectedNode = canvas.nodes.get(selectedNodesData[0].id)
    if (!selectedNode) return

    CanvasHelper.addPopupMenuOption(
      canvas,
      CanvasHelper.createPopupMenuOption({
        id: 'start-node',
        label: 'Set as start slide',
        icon: 'play',
        callback: () => this.setStartNode(canvas, selectedNode)
      })
    )
  }

  private setStartNode(canvas: Canvas, node: CanvasNode | undefined) {
    if (!node) return
    canvas.metadata['startNode'] = node.getData().id
  }

  private getDefaultSlideSize(): Size {
    const slideSize = this.plugin.settings.getSetting('defaultSlideDimensions')
    return { width: slideSize[0], height: slideSize[1] }
  }

  private getSlideAspectRatio(): number {
    const slideSize = this.getDefaultSlideSize()
    return slideSize.width / slideSize.height
  }

  private addSlide(canvas: Canvas, pos?: Position, bbox?: BBox) {
    const isStartNode = canvas.metadata['startNode'] === undefined
    const slideSize = this.getDefaultSlideSize()
    const slideAspectRatio = this.getSlideAspectRatio()

    if (bbox) {
      const bboxWidth = bbox.maxX - bbox.minX
      const bboxHeight = bbox.maxY - bbox.minY

      // Make sure the nodes fit inside the bounding box while keeping the aspect ratio
      if (bboxWidth / bboxHeight > slideAspectRatio) {
        slideSize.width = bboxWidth
        slideSize.height = bboxWidth / slideAspectRatio
      } else {
        slideSize.height = bboxHeight
        slideSize.width = bboxHeight * slideAspectRatio
      }

      pos = {
        x: bbox.minX,
        y: bbox.minY
      }
    }

    // If no position is provided, use the center of the canvas
    if (!pos) pos = CanvasHelper.getCenterCoordinates(canvas, this.getDefaultSlideSize())

    const groupNode = canvas.createGroupNode({
      pos: pos,
      size: slideSize,
      label: isStartNode ? START_SLIDE_NAME : DEFAULT_SLIDE_NAME,
      focus: false,
    })

    groupNode.setData({
      ...groupNode.getData(),
      ratio: slideAspectRatio
    })

    if (isStartNode) canvas.metadata['startNode'] = groupNode.getData().id
  }

  private async animateNodeTransition(canvas: Canvas, fromNode: CanvasNode | undefined, toNode: CanvasNode) {
    const removePadding = this.plugin.settings.getSetting('zoomToSlideWithoutPadding')
    const animationDurationMs = this.plugin.settings.getSetting('slideTransitionAnimationDuration') * 1000

    const toNodeBBox = CanvasHelper.getSmallestAllowedZoomBBox(canvas, toNode.getBBox())
    const toNodeBBoxPadded = removePadding ? toNodeBBox : BBoxHelper.enlargeBBox(toNodeBBox, 50)

    if (animationDurationMs > 0 && fromNode) {
      const animationIntensity = this.plugin.settings.getSetting('slideTransitionAnimationIntensity')

      const fromNodeBBox = CanvasHelper.getSmallestAllowedZoomBBox(canvas, fromNode.getBBox())
      const fromNodeBBoxPadded = removePadding ? fromNodeBBox : BBoxHelper.enlargeBBox(fromNodeBBox, 50)

      const currentNodeBBoxEnlarged = BBoxHelper.scaleBBox(fromNodeBBoxPadded, animationIntensity)
      canvas.zoomToRealBbox(currentNodeBBoxEnlarged)

      await sleep(animationDurationMs / 2)

      if (fromNode.getData().id !== toNode.getData().id) {
        const nextNodeBBoxEnlarged = BBoxHelper.scaleBBox(toNodeBBoxPadded, animationIntensity)
        canvas.zoomToRealBbox(nextNodeBBoxEnlarged)

        await sleep(animationDurationMs / 2)
      }
    }

    canvas.zoomToRealBbox(toNodeBBoxPadded)
  }

  private async startPresentation(canvas: Canvas, tryContinue = false) {
    // Only reset visited nodes if we are not trying to continue
    if (!tryContinue || this.visitedNodeIds.length === 0) {
      const startNode = canvas.metadata['startNode'] && canvas.nodes.get(canvas.metadata['startNode'])
      if (!startNode) {
        new Notice('No start node found. Please mark a node as a start node through the popup menu.')
        return
      }

      this.visitedNodeIds = [startNode.getData().id]
      this.traveledEdges = []
    }

    // Save current viewport
    this.savedViewport = {
      x: canvas.tx,
      y: canvas.ty,
      zoom: canvas.tZoom,
    }

    const shouldEnterFullscreen = this.plugin.settings.getSetting('fullscreenPresentationEnabled')
    this.presentationUsesFullscreen = shouldEnterFullscreen

    canvas.wrapperEl.focus()
    canvas.wrapperEl.classList.add('presentation-mode')

    if (shouldEnterFullscreen) {
      try {
        await canvas.wrapperEl.requestFullscreen()
      } catch {
        // If fullscreen fails, fall back to windowed mode for this session
        this.presentationUsesFullscreen = false
      }
    }

    // Lock canvas
    canvas.setReadonly(true)

    // Disable zoom clamping
    if (this.plugin.settings.getSetting('useUnclampedZoomWhilePresenting'))
      canvas.screenshotting = true

    // Register event handler for keyboard navigation
    canvas.wrapperEl.onkeydown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        this.endPresentation(canvas)
        return
      }

      if (this.isWaitingForLetterInput) {
        const letterShortcutIndex = LETTER_SHORTCUTS.indexOf(e.key);

        const fromNodeId = this.visitedNodeIds.last()
        if (!fromNodeId)
          return

        const fromNode = canvas.nodes.get(fromNodeId)
        if (!fromNode)
          return
        
        try {
          if (letterShortcutIndex === -1) 
            throw new Error()

          const edges = this.getEdgesForNodeSorted(canvas, fromNode);
          const selectedEdge = edges[letterShortcutIndex];

          if (!selectedEdge)
            throw new Error()

          this.traveledEdges.push(selectedEdge.edge.getData().id)
          this.visitedNodeIds.push(selectedEdge.node.getData().id)
          void this.animateNodeTransition(canvas, fromNode, selectedEdge.node)
          this.hideJumpKeys(canvas)
        } catch {
          // Could not find matching edge
          void this.animateNodeTransition(canvas, fromNode, fromNode)
          this.hideJumpKeys(canvas);
        }
      }

      if (this.plugin.settings.getSetting('useArrowKeysToChangeSlides')) {
        const direction = ARROW_SIDE_MAPPINGS[e.key]
        if (direction) {
          this.nextNode(canvas, direction)
          return;
        }
      }

      if (this.plugin.settings.getSetting('usePgUpPgDownKeysToChangeSlides')) {
        if (e.key === 'PageDown') {
          this.nextNode(canvas)
          return
        }

        if (e.key === 'PageUp') {
          this.previousNode(canvas)
          return
        }
      }

      if (this.plugin.settings.getSetting('useLetterKeysToChangeSlides')) {
        if (e.key === 'j') {
          this.showJumpKeys(canvas);
          return
        }
      }
    }

    if (this.presentationUsesFullscreen) {
      // Keep modals while in fullscreen mode
      this.fullscreenModalObserver = new MutationObserver((mutationRecords) => {
        mutationRecords.forEach((mutationRecord) => {
          mutationRecord.addedNodes.forEach((node) => {
            activeDocument.body.removeChild(node)
            activeDocument.fullscreenElement?.appendChild(node)
          })
        })

        const inputField = activeDocument.querySelector('.prompt-input') as HTMLInputElement
        if (inputField) inputField.focus()
      })
      this.fullscreenModalObserver.observe(activeDocument.body, { childList: true })

      // Register event handler for exiting presentation mode
      this.fullscreenListener = (_e: Event) => {
        if (activeDocument.fullscreenElement) return
        this.endPresentation(canvas)
      }
      activeDocument.addEventListener("fullscreenchange", this.fullscreenListener)
    }

    this.isPresentationMode = true

    // Wait for fullscreen to be enabled
    if (this.presentationUsesFullscreen)
      await sleep(500)

    // Zoom to first node
    const startNodeId = this.visitedNodeIds.first()
    if (!startNodeId) return

    const startNode = canvas.nodes.get(startNodeId)
    if (!startNode) return

    void this.animateNodeTransition(canvas, undefined, startNode)
  }

  private getEdgesForNodeSorted(canvas: Canvas, node: CanvasNode) {
    return canvas.getEdgesForNode(node).map((edge: CanvasEdge) => {
        const toNode = edge.from.node.id === node.id ? edge.to.node : edge.from.node;
        const direction = edge.from.node.id === node.id ? 'from' : 'to';
        const label = edge.label || ((toNode.getData() as CanvasGroupNodeData).label);
        return { node: toNode, edge, label, side: edge[direction].side  }
      }).sort(({ label: labelA }, { label: labelB }) => {
        if (!labelA) return 1
        if (!labelB) return -1

        return labelA.localeCompare(labelB)
      })
  }

  private showJumpKeys(canvas: Canvas) {
    this.isWaitingForLetterInput = true;

    const fromNodeId = this.visitedNodeIds.last()
    if (!fromNodeId) return

    const fromNode = canvas.nodes.get(fromNodeId)
    if (!fromNode) return

    const edges = this.getEdgesForNodeSorted(canvas, fromNode);

    if (edges.length > 48) {
      console.warn('too many edges to generate shortcuts!');
      this.isWaitingForLetterInput = false;
      return;
    }

    const sides: Record<NodeSide, string[]> = {
      left: [],
      right: [],
      top: [],
      bottom: []
    };

    edges.forEach(({ node, edge, label, side }, i) => {
      sides[side].push(`${LETTER_SHORTCUTS[i]}: ${label}`);
    });

    const bbox = fromNode.getBBox();

    for (const [side, labels] of Object.entries(sides)) {
      if (labels.length === 0) continue

      const center = BBoxHelper.getCenterOfBBoxSide(bbox, side as Side);
      const jumpLabelEl = canvas.canvasEl.createEl('div', { cls: 'jump-key-tooltip' })
      labels.forEach((label) => {
        const labelEl = jumpLabelEl.createEl('span');
        labelEl.textContent = label;
      });

      const offsetY = side === 'top' ? '20%' : side === 'bottom' ? '80%' : '50%';
      const offsetX = side === 'left' ? '20%' : side === 'right' ? '80%' : '50%';
      jumpLabelEl.setCssStyles({ transform: `translate(calc(${center.x}px - ${offsetX}), calc(${center.y}px - ${offsetY}))` });
    }

  }

  private hideJumpKeys(canvas: Canvas) {
    this.isWaitingForLetterInput = false;

    const tooltips = Array.from(canvas.canvasEl.querySelectorAll('.jump-key-tooltip'));
    tooltips.forEach((el) => canvas.canvasEl.removeChild(el));
  }

  private endPresentation(canvas: Canvas) {
    if (!this.isPresentationMode) return

    // Unregister event handlers
    if (this.presentationUsesFullscreen) {
      this.fullscreenModalObserver?.disconnect()
      this.fullscreenModalObserver = null
      if (this.fullscreenListener) activeDocument.removeEventListener("fullscreenchange", this.fullscreenListener)
      this.fullscreenListener = null

      // Exit fullscreen mode
      if (activeDocument.fullscreenElement) void activeDocument.exitFullscreen()
    }
    canvas.wrapperEl.onkeydown = null

    // Unlock canvas
    canvas.setReadonly(false)

    // Re-enable zoom clamping
    if (this.plugin.settings.getSetting('useUnclampedZoomWhilePresenting'))
      canvas.screenshotting = false

    // Remove styles
    canvas.wrapperEl.classList.remove('presentation-mode')

    // Reset viewport
    if (this.plugin.settings.getSetting('resetViewportOnPresentationEnd'))
      canvas.setViewport(this.savedViewport.x, this.savedViewport.y, this.savedViewport.zoom)

    this.isPresentationMode = false
    this.hideJumpKeys(canvas)
    this.presentationUsesFullscreen = false
  }

  private getNextUntraveledEdge(edges: CanvasEdge[]): CanvasEdge | undefined {
    return edges.filter(edge =>
      !this.traveledEdges.includes(edge.getData().id)
    ).first() ?? edges.last()
  }

  private nextNode(canvas: Canvas, direction?: NodeSide) {
    const directionalNavigationEnabled = this.plugin.settings.getSetting("useDirectionalSlideNavigation")
    if (!directionalNavigationEnabled && direction === "left")
      return this.previousNode(canvas)

    const fromNodeId = this.visitedNodeIds.last()
    if (!fromNodeId) return

    const fromNode = canvas.nodes.get(fromNodeId)
    if (!fromNode) return

    const outgoingEdges = canvas.getEdgesForNode(fromNode)
      .filter((edge: CanvasEdge) => edge.from.node.getData().id === fromNodeId)
    let toNode = outgoingEdges.first()?.to.node

    // Create map of edge labels to nodes
    const sortedOutgoingEdges = outgoingEdges
      .sort((a: CanvasEdge, b: CanvasEdge) => {
        if (!a.label) return 1
        if (!b.label) return -1

        return a.label.localeCompare(b.label)
      })

    let nextEdge: CanvasEdge | undefined
    if (directionalNavigationEnabled && direction) {
      const directionCompliantEdges = sortedOutgoingEdges
        .filter((edge: CanvasEdge) => edge.from.side === direction)

      // Try to find the first non-traveled edge, fallback to last
      nextEdge = this.getNextUntraveledEdge(directionCompliantEdges)
      toNode = nextEdge?.to?.node

      // Also consider bidirectional edges for directional navigation
      if (!nextEdge) {
        const bidirectionalEdges = canvas.getEdgesForNode(fromNode).filter((edge: CanvasEdge) =>
          edge.to.node.getData().id === fromNodeId &&
          edge.to.end === 'arrow' &&
          edge.to.side === direction
        )

        nextEdge = this.getNextUntraveledEdge(bidirectionalEdges)
        toNode = nextEdge?.from?.node
      }
    }

    // If there are multiple outgoing edges, we need to look at the edge label
    // But skip if directional navigation is enabled and a direction edge was already found
    if (!nextEdge && outgoingEdges.length > 1) {
      nextEdge ??= this.getNextUntraveledEdge(sortedOutgoingEdges)
      toNode = nextEdge?.to?.node
    }

    if (nextEdge) this.traveledEdges.push(nextEdge.getData().id)

    if (toNode) {
      this.visitedNodeIds.push(toNode.getData().id)
      void this.animateNodeTransition(canvas, fromNode, toNode)
    } else {
      // No more nodes left, animate to same node
      void this.animateNodeTransition(canvas, fromNode, fromNode)
    }
  }

  private previousNode(canvas: Canvas) {
    const fromNodeId = this.visitedNodeIds.pop()
    if (!fromNodeId) return

    // Undo the last traveled edge
    this.traveledEdges.pop()

    const fromNode = canvas.nodes.get(fromNodeId)
    if (!fromNode) return

    const toNodeId = this.visitedNodeIds.last()
    let toNode = toNodeId ? canvas.nodes.get(toNodeId) : null

    // Fall back to same node if there are no more nodes before
    if (!toNode) {
      toNode = fromNode
      this.visitedNodeIds.push(fromNodeId)
    }

    void this.animateNodeTransition(canvas, fromNode, toNode)
  }
}
