'use strict';

const { open } = require('./globalstorage.js');

const schema = {
  entities: {
    Author: { name: 'string', email: 'string' },
    Post: {
      fields: {
        title: 'string',
        content: { type: 'string', text: true },
        author: { one: 'Author' },
      },
      strategy: 'versioned',
    },
  },
};

const main = async () => {
  const storage = await open({ path: './gs-example', schema });

  const author = await storage.Author.insert({
    name: 'Timur',
    email: 'timur@example.com',
  });
  author.email = 'timur.shemsedinov@gmail.com';
  await author.save();

  const post = { title: 'Example', content: 'Text', author: author.id };
  const postRecord = await storage.Post.insert(post);

  postRecord.on('change', ({ id, revision }) => {
    console.log('Record committed:', { id, revision });
  });

  console.log('Title:', postRecord.title);
  postRecord.content += ' example';
  postRecord.title = 'Updated Example';
  console.log('Delta before save:', postRecord.delta());
  await postRecord.save();

  const postAuthor = await postRecord.author.record();
  console.log('Author name:', postAuthor.name);

  const page = await storage.query({ entity: 'Post', text: 'example' });
  console.log('Found posts:', page.items.length);

  const { valid } = await storage.validate();
  console.log('Stored revisions are valid:', valid);
  await storage.close();
};

main();
