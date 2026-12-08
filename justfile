set shell := ["bash", "-euo", "pipefail", "-c"]

mod ts
mod py
mod demo

default:
  @just --list

build:
  just ts build
  just py build

check:
  just ts check
  just py check

fmt:
  just ts fmt
  just py fmt

lint:
  just ts lint
  just py lint

test:
  just ts test
  just py test

benchmark *args="":
  just ts benchmark {{args}}
  @echo ""
  just py benchmark {{args}}
