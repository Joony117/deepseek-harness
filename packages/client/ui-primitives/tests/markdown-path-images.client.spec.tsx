// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://shell.example/work/"}
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { MarkdownText } from './markdown-test-components.tsx'
import type { MarkdownPathImages } from '../src/client/markdown/MarkdownText.tsx'

afterEach(cleanup)

const LOCAL_IMAGE = '![diagram](/tmp/graph.png)'

/** Drop the per-mount load tag to compare against the resolver's URL. */
const resolverSrc = (image: Element | null | undefined): string | undefined =>
  image?.getAttribute('src')?.replace(/[?&]load=\d+$/u, '')

const mapping = (value: string): string | undefined =>
  value === '/tmp/graph.png' ? 'http://127.0.0.1/graph.png' : undefined

describe('MarkdownText local-path images', () => {
  it.each([false, true])('keeps unresolved paths inert, including app routes (streaming %s)', (streaming) => {
    const text = [
      LOCAL_IMAGE, '![action](/api/some-action)', '![page](/settings)', '![diagram2](./diagram.png)',
      '![asset](assets/pic.png)', '![plot](/images/plot.png)', '![parent](../api/request)',
      '[![linked](/api/linked)](https://example.com)', '![ref][image]', '[image]: /api/ref',
    ].join('\n\n')
    const view = render(<MarkdownText text={text} streaming={streaming} />)
    expect(view.container.querySelector('img')).toBeNull()
    expect(view.container.innerHTML).not.toContain('/api/')
    expect(view.getByText('diagram')).toBeTruthy()
    expect(view.getByText('action')).toBeTruthy()
    expect(view.getByRole('link', { name: 'linked' })).toBeTruthy()
    expect(view.getByText('ref')).toBeTruthy()
  })

  it('rewrites a local image path through the vocabulary', () => {
    const pathImages: MarkdownPathImages = { resolve: mapping }
    const { container } = render(<MarkdownText text={LOCAL_IMAGE} pathImages={pathImages} />)
    const image = container.querySelector('img')
    expect(image?.getAttribute('src')).toBe('http://127.0.0.1/graph.png')
    expect(image?.getAttribute('alt')).toBe('diagram')
  })

  it.each(['diagram', ''])('shows authored text after an image fails with alt %j', (alt) => {
    const pathImages: MarkdownPathImages = { resolve: mapping }
    const { container } = render(
      <MarkdownText text={`![${alt}](/tmp/graph.png)`} pathImages={pathImages} />,
    )
    fireEvent.error(screen.getByAltText(alt))
    expect(container.querySelector('img')).toBeNull()
    expect(container.textContent).toBe(alt || '/tmp/graph.png')
  })

  it('loads a replacement destination after the preceding image failed', () => {
    const pathImages: MarkdownPathImages = { resolve: value => `http://localhost${value}` }
    const { container, rerender } = render(
      <MarkdownText text={LOCAL_IMAGE} pathImages={pathImages} />,
    )
    fireEvent.error(screen.getByRole('img'))
    rerender(<MarkdownText text="![](/tmp/replacement.png)" pathImages={pathImages} />)
    expect(resolverSrc(container.querySelector('img')))
      .toBe('http://localhost/tmp/replacement.png')
  })

  it('keeps the alt fallback when the vocabulary misses', () => {
    const pathImages: MarkdownPathImages = { resolve: () => undefined }
    const { container } = render(<MarkdownText text={LOCAL_IMAGE} pathImages={pathImages} />)
    expect(container.querySelector('img')).toBeNull()
    expect(screen.getByText('diagram')).toBeTruthy()
  })

  it('accepts data and blob vocabulary results', () => {
    const data: MarkdownPathImages = { resolve: () => 'data:image/png;base64,AAAA' }
    const blob: MarkdownPathImages = { resolve: () => 'blob:https://example.com/id' }
    const dataRender = render(<MarkdownText text={LOCAL_IMAGE} pathImages={data} />)
    const blobRender = render(<MarkdownText text={LOCAL_IMAGE} pathImages={blob} />)
    expect(dataRender.container.querySelector('img')?.getAttribute('src'))
      .toBe('data:image/png;base64,AAAA')
    expect(blobRender.container.querySelector('img')?.getAttribute('src'))
      .toBe('blob:https://example.com/id')
  })

  it('rejects non-absolute vocabulary results', () => {
    for (const result of ['relative.png', '/api/image?path=%2Ftmp%2Fx.png', 'ftp://host/x.png']) {
      const pathImages: MarkdownPathImages = { resolve: () => result }
      const { container, unmount } = render(<MarkdownText text={LOCAL_IMAGE} pathImages={pathImages} />)
      expect(container.querySelector('img')).toBeNull()
      unmount()
    }
  })

  it('limits same-origin Web previews to resolver-selected media routes under the app base', () => {
    const url = 'https://shell.example/work/api/plugin-manager/detail-file?bundle=b&document=d&path=p.png'
    const view = render(<MarkdownText text={`![authored](${url})`} />)
    expect(view.container.querySelector('img')).toBeNull()
    view.rerender(<MarkdownText text={LOCAL_IMAGE} pathImages={{ resolve: () => url }} />)
    expect(view.getByRole('img').getAttribute('src')).toBe(url)
    for (const result of ['https://shell.example/work/api/action?x=1', 'https://shell.example/api/file?path=x',
      'https://external.example/work/api/file?path=x', 'https://shell.example/work/api/file-other?path=x']) {
      view.rerender(<MarkdownText text={LOCAL_IMAGE} pathImages={{ resolve: () => result }} />)
      expect(view.container.querySelector('img')).toBeNull()
    }
  })

  it('accepts only the Desktop media routes from a local image resolver', () => {
    const src = 'dsh-app://app/api/file?path=%2Ftmp%2Fgraph.png'
    const view = render(<MarkdownText text={LOCAL_IMAGE} streaming pathImages={{ resolve: () => src }} />)
    expect(view.container.querySelector('img')).toBeNull()
    view.rerender(<MarkdownText text={LOCAL_IMAGE} pathImages={{ resolve: () => src }} />)
    expect(resolverSrc(view.getByRole('img'))).toBe(src)
    const detail = 'dsh-app://app/api/plugin-market/detail-file?document=d&path=a.png'
    const bundle = 'dsh-app://app/api/plugin-manager/detail-file?bundle=b&document=README.md&path=a.png'
    for (const route of [detail, bundle]) {
      view.rerender(<MarkdownText text={LOCAL_IMAGE} pathImages={{ resolve: () => route }} />)
      expect(view.getByRole('img').getAttribute('src')).toBe(route)
    }
    for (const result of ['dsh-app://shell/api/file?path=x', 'dsh-app://app/assets/image.png',
      'dsh-app://app/api/file-other?path=x', 'dsh-app://app.example/api/file?path=x', 'dsh-app://app/api/plugin-market/other?path=x',
      'dsh-app://app/api/plugin-manager/other?path=x']) {
      view.rerender(<MarkdownText text={LOCAL_IMAGE} pathImages={{ resolve: () => result }} />)
      expect(view.container.querySelector('img')).toBeNull()
    }
    view.rerender(<MarkdownText text={`![diagram](${src})`} />)
    expect(view.container.querySelector('img')).toBeNull()
  })

  it('gives each newly mounted image of one path its own source and keeps it across rerenders', () => {
    const pathImages: MarkdownPathImages = { resolve: () => 'https://localhost/api/file?path=%2Ftmp%2Fgraph.png' }
    const first = render(<MarkdownText text={LOCAL_IMAGE} pathImages={pathImages} />)
    const src = first.container.querySelector('img')?.getAttribute('src')
    expect(src).toMatch(/^https:\/\/localhost\/api\/file\?path=%2Ftmp%2Fgraph\.png&load=\d+$/u)
    first.rerender(<MarkdownText text={LOCAL_IMAGE} pathImages={pathImages} />)
    expect(first.container.querySelector('img')?.getAttribute('src')).toBe(src)
    const second = render(<MarkdownText text={LOCAL_IMAGE} pathImages={pathImages} />)
    expect(second.container.querySelector('img')?.getAttribute('src')).not.toBe(src)
    const bare = render(<MarkdownText text={LOCAL_IMAGE} pathImages={{ resolve: () => 'https://localhost/api/file' }} />)
    expect(bare.container.querySelector('img')?.getAttribute('src')).toMatch(/^https:\/\/localhost\/api\/file\?load=\d+$/u)
  })

  it('keeps external destinations inert even when the vocabulary maps them to a local image', () => {
    const remote = '![remote](https://example.com/a.png)'
    const pathImages: MarkdownPathImages = { resolve: () => 'http://localhost/b.png' }
    const { container } = render(<MarkdownText text={remote} pathImages={pathImages} />)
    expect(container.querySelector('img')).toBeNull()
    expect(screen.getByText('remote')).toBeTruthy()
  })

  it('rewrites reference-style local image destinations', () => {
    const reference = ['![diagram][fig]', '', '[fig]: /tmp/graph.png'].join('\n')
    const pathImages: MarkdownPathImages = { resolve: mapping }
    const { container } = render(<MarkdownText text={reference} pathImages={pathImages} />)
    expect(resolverSrc(container.querySelector('img')))
      .toBe('http://127.0.0.1/graph.png')
  })

  it('applies the vocabulary only to settled renders, never while streaming', () => {
    const pathImages: MarkdownPathImages = { resolve: mapping }
    const { container, rerender } = render(
      <MarkdownText text={LOCAL_IMAGE} streaming pathImages={pathImages} />,
    )
    // Streaming messages may still grow, so their prose keeps the inert alt
    // fallback until the settled pass self-heals it.
    expect(container.querySelector('img')).toBeNull()
    rerender(<MarkdownText text={LOCAL_IMAGE} pathImages={pathImages} />)
    expect(resolverSrc(container.querySelector('img')))
      .toBe('http://127.0.0.1/graph.png')
  })
})

it.each([false, true])('keeps remote inline, linked and reference images inert (streaming %s)', (streaming) => {
  const url = 'https://evil.example/pixel.png?secret=1'
  const text = `![pixel](${url}) [![badge](http://evil.example/img)](https://example.com) ![reference][r]\n\n[r]: ${url}\n\nTail`
  const view = render(<MarkdownText text={text} streaming={streaming} />)
  expect(view.container.querySelector('img')).toBeNull()
  expect(view.container.innerHTML).not.toContain('secret=1')
  expect(view.getByText('pixel')).toBeTruthy()
  expect(view.getByRole('link', { name: 'badge' })).toBeTruthy()
  expect(view.getByText('reference')).toBeTruthy()
  view.rerender(<MarkdownText text={text} streaming={!streaming} />)
  expect(view.container.querySelector('img')).toBeNull()
})

it.each(['data:image/png;base64,AAAA', 'blob:https://example.com/id',
  'http://127.0.0.1:5000/x', 'http://localhost:8000/x'])('renders a local image from %s', (src) => {
  const { getByAltText } = render(<MarkdownText text={`![local](${src})`} />)
  expect(getByAltText('local').getAttribute('src')).toBe(src)
})

it.each(['http://127.1.2.3:5000/x', 'http://[::1]:8080/x', 'http://sub.localhost/x', 'https://localhost/x',
  'http://127.1/x', 'http://localhost@127.0.0.1/x'])('requires an explicit Web loopback source for authored images: %s', (src) => {
  const view = render(<MarkdownText text={`![alt](${src})`} />)
  expect(view.container.querySelector('img')).toBeNull()
  expect(view.getByText('alt')).toBeTruthy()
})

it.each(['//evil.example/path', '/\\evil.example/path', 'https://127.0.0.1.example/path', 'https://localhost@evil.example/path',
  'data:text/html,example', 'https://evil.example/pixel.png?secret=1'])('refuses %s as authored or resolver-provided content', (src) => {
  const view = render(<MarkdownText text={`![alt](${src})`} />)
  expect(view.container.querySelector('img')).toBeNull()
  view.rerender(<MarkdownText text={LOCAL_IMAGE} pathImages={{ resolve: () => src }} />)
  expect(view.container.querySelector('img')).toBeNull()
  expect(view.getByText('diagram')).toBeTruthy()
})

it('labels an external image without alt text by hostname and keeps the query out of the DOM', () => {
  const view = render(<MarkdownText text="![](https://evil.example/pixel.png?secret=1)" />)
  expect(view.container.querySelector('img')).toBeNull()
  expect(view.getByText('evil.example')).toBeTruthy()
  expect(view.container.innerHTML).not.toContain('secret=1')
})
