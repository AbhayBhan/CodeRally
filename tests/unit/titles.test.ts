import assert from 'node:assert/strict'
import { test } from 'node:test'
import { cleanTitle, fallbackTitle } from '../../backend/src/agent/titles.ts'

test('conversation titles are cleaned, and fall back to the first words', () => {
  assert.equal(cleanTitle('Header Dark Mode Toggle'), 'Header Dark Mode Toggle')
  assert.equal(cleanTitle('"Project Overview."'), 'Project Overview')
  assert.equal(cleanTitle('Title: **Budget Tracker Setup**\n'), 'Budget Tracker Setup')
  assert.equal(cleanTitle('<think>short</think>\nCSV Import Fix'), 'CSV Import Fix')
  assert.equal(cleanTitle(''), undefined)
  assert.equal(cleanTitle('word '.repeat(20)), undefined)
  assert.equal(fallbackTitle('Explain the project'), 'Explain the project')
  assert.equal(
    fallbackTitle('Add a dark mode toggle to the header and remember it'),
    'Add a dark mode toggle to…',
  )
  assert.equal(fallbackTitle('   '), 'New conversation')
})
