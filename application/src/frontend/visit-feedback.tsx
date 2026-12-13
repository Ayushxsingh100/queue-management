import { useId, useState, type FormEvent } from 'react'
import { Button } from './components'
import { ApiFailure, write } from './identity-client'

export function VisitFeedback({ path, secret }: { path: string; secret: string }) {
  const heading = useId()
  const [busy, setBusy] = useState(false)
  const [recorded, setRecorded] = useState(false)
  const [error, setError] = useState('')

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy || recorded) return
    const form = new FormData(event.currentTarget)
    setBusy(true)
    setError('')
    try {
      await write(path,{ rating:Number(form.get('rating')), comment:form.get('comment') },'POST',{ 'X-Queue-Key':secret })
      setRecorded(true)
    } catch (failure) {
      setError(failure instanceof ApiFailure && failure.code==='feedback_already_recorded' ?
        'Feedback has already been submitted for this visit.' : 'Feedback could not be submitted. Try again while your pass is active.')
    } finally {
      setBusy(false)
    }
  }

  return <section aria-labelledby={heading} className="mt-4">
    <h2 id={heading} className="queue-heading">Visit feedback</h2>
    {recorded ? <p role="status">Thank you. Your feedback was saved for the business.</p> : <form className="queue-form" onSubmit={submit}>
      <label>Rating
        <select name="rating" className="ui-input" defaultValue="" required>
          <option value="" disabled>Choose a rating</option>
          <option value="5">5 · Very good</option>
          <option value="4">4 · Good</option>
          <option value="3">3 · Fair</option>
          <option value="2">2 · Poor</option>
          <option value="1">1 · Very poor</option>
        </select>
      </label>
      <label>Comment (optional)
        <textarea name="comment" className="ui-input" maxLength={500} rows={3} aria-describedby={heading+'-privacy'} />
      </label>
      <p id={heading+'-privacy'} className="muted">Please leave out contact, payment, and health information.</p>
      {error && <p role="alert">{error}</p>}
      <div><Button disabled={busy}>Send feedback</Button></div>
    </form>}
  </section>
}
