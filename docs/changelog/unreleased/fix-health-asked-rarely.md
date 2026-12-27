### Changed

- `x new`: the test services are asked each second whether they are healthy only until they answer,
  then twice a minute. They stay up between runs, and a check a second cost about a tenth of a
  processor for each service, all day. The start is as quick as before. It needs Docker Engine 25;
  [Upgrading](https://github.com/developerz-ai/ultimate/wiki/Upgrading) has the lines for an app
  that has the file already.
